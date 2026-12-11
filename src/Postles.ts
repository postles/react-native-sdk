import { AppState, Linking } from 'react-native'
import type {
    PostlesConfig,
    Identity,
    Alias,
    Event,
    Device,
    IdentifyParams,
    TrackParams,
    DeviceRegistrationParams,
    PostlesNotification,
    InAppRefreshOptions,
    GetNotificationsOptions,
    Page,
    SubscriptionPreference,
    SubscriptionState,
    Topic,
    TopicChannel,
    TopicUpdate,
} from './models'
import { NetworkManager } from './network'
import { toTopic, toTopicChannel } from './topics'
import { PostlesStorage } from './storage'
import { generateUUID } from './utils'
import { getDeviceInfo, getDeviceLocale, getDeviceTimezone } from './device'

const inAppFetchThrottleMs = 30_000
const defaultInAppCacheMaxAgeMs = 5 * 60_000
const inAppCacheLimit = 100

const normalizeScreen = (name: string): string => name.trim().toLowerCase()

const toNotification = (item: any): PostlesNotification => ({
    id: item.id,
    contentType: item.content_type,
    content: {
        ...item.content,
        readOnShow: item.content?.read_on_show,
        screens: Array.isArray(item.content?.screens)
            ? item.content.screens.filter((name: unknown) => typeof name === 'string')
            : [],
    },
    readAt: item.read_at,
    expiresAt: item.expires_at,
})

const isSilentInAppPush = (data: Record<string, any>): boolean => {
    const check = data.check_in_app_messages
    if (check === true || check === 'true') return true

    const aps = data.aps
    return Number(aps?.['content-available']) === 1 && !aps.alert
}

export class Postles {
    private config: PostlesConfig
    private network: NetworkManager
    private storage: PostlesStorage
    private anonymousId: string
    private externalId: string | null = null
    private deviceId: string
    private lastInAppFetch = 0
    private inAppRefreshListeners = new Set<(options: InAppRefreshOptions) => void>()
    private notificationsInFlight: Promise<Page<PostlesNotification>> | null = null
    private notificationsQueued: Promise<Page<PostlesNotification>> | null = null
    private inbox: PostlesNotification[] = []
    private inboxFetchedAt = 0
    private inboxGeneration = 0
    private inboxStale = true
    private pendingConsumes: number[] = []
    private consumedDuringFetch = new Set<number>()

    private constructor(
        config: PostlesConfig,
        anonymousId: string,
        deviceId: string,
        externalId: string | null
    ) {
        this.config = config
        this.network = new NetworkManager(config)
        this.storage = new PostlesStorage()
        this.anonymousId = anonymousId
        this.deviceId = deviceId
        this.externalId = externalId
    }

    /**
     * Create and boot a Postles instance. Called by PostlesProvider.
     */
    static async create(config: PostlesConfig): Promise<Postles> {
        const storage = new PostlesStorage()

        let anonId = await storage.getAnonymousId()
        if (!anonId) {
            anonId = generateUUID()
            await storage.setAnonymousId(anonId)
        }

        let devId = await storage.getDeviceId()
        if (!devId) {
            devId = generateUUID()
            await storage.setDeviceId(devId)
        }

        const externalId = await storage.getExternalId()

        const postles = new Postles(config, anonId, devId, externalId)
        postles.inbox = await storage.getInbox()
        postles.inboxFetchedAt = await storage.getInboxFetchedAt()
        postles.pendingConsumes = await storage.getPendingConsumes()
        AppState.addEventListener('change', (state) => {
            if (state === 'active') postles.inboxStale = true
        })
        return postles
    }

    /**
     * Identify a user.
     *
     * Can be used for anonymous or known users. When a user transitions
     * from anonymous to known, alias is automatically called to merge
     * the user histories.
     *
     * Call identify whenever user traits change to keep them updated.
     */
    async identify(params: IdentifyParams): Promise<void> {
        // Auto-alias when transitioning from anonymous to known
        if (!this.externalId && params.id) {
            await this.alias(this.anonymousId, params.id)
        }

        await this.setExternalId(params.id)

        const identity: Identity = {
            anonymous_id: this.anonymousId,
            external_id: params.id,
            email: params.email,
            phone: params.phone,
            locale: params.locale ?? getDeviceLocale(),
            timezone: params.timezone ?? getDeviceTimezone(),
            data: params.traits,
        }

        await this.network.post('identify', identity)
    }

    /**
     * Track an event.
     *
     * Events can be sent for both anonymous and identified users
     * to trigger journeys or lists in Postles.
     */
    async track(params: TrackParams): Promise<void> {
        const event: Event = {
            name: params.event,
            anonymous_id: this.anonymousId,
            external_id: this.externalId ?? undefined,
            data: params.properties,
            geo: params.geo,
        }

        await this.postEvent(event)
    }

    /**
     * Alias an anonymous user to a known user.
     *
     * This is automatically called by identify() when a user transitions
     * from anonymous to known.
     */
    async alias(anonymousId: string, externalId: string): Promise<void> {
        await this.setExternalId(externalId)

        const alias: Alias = {
            anonymous_id: anonymousId,
            external_id: externalId,
        }

        await this.network.post('alias', alias)
    }

    /**
     * Register the current device with an optional push notification token.
     *
     * Pass the token as a string from whatever push notification library
     * you use (e.g. Firebase, Expo, push-notification-ios).
     */
    async register(params?: DeviceRegistrationParams): Promise<void> {
        const info = await getDeviceInfo()

        const device: Device = {
            anonymous_id: this.anonymousId,
            external_id: this.externalId ?? undefined,
            device_id: this.deviceId,
            token: params?.token,
            os: info.os,
            os_version: info.osVersion,
            model: info.model,
            app_build: info.appBuild,
            app_version: info.appVersion,
        }

        await this.network.post('devices', device)
    }

    /** Fetch in-app notifications; `fresh` refetches after a running request, `screen` reads that screen's cached matches. */
    getNotifications(options: GetNotificationsOptions = {}): Promise<Page<PostlesNotification>> {
        if (options.screen !== undefined) {
            return this.getScreenNotifications(options.screen, options.fresh === true)
        }

        const inFlight = this.notificationsInFlight
        if (!inFlight) return this.startNotificationsFetch()
        if (!options.fresh) return inFlight

        this.notificationsQueued ??= inFlight
            .catch(() => undefined)
            .then(() => {
                this.notificationsQueued = null
                return this.startNotificationsFetch()
            })
        return this.notificationsQueued
    }

    private startNotificationsFetch(): Promise<Page<PostlesNotification>> {
        this.lastInAppFetch = Date.now()
        const request = this.fetchNotifications().finally(() => {
            if (this.notificationsInFlight === request) this.notificationsInFlight = null
        })
        this.notificationsInFlight = request
        return request
    }

    private async getScreenNotifications(
        screen: string,
        fresh: boolean
    ): Promise<Page<PostlesNotification>> {
        const maxAge = this.config.inAppCacheMaxAgeMs ?? defaultInAppCacheMaxAgeMs
        const age = Date.now() - this.inboxFetchedAt
        if (fresh || this.inboxStale || !this.inboxFetchedAt || age < 0 || age > maxAge) {
            await this.getNotifications({ fresh: fresh || this.inboxStale })
        } else if (this.notificationsInFlight) {
            await this.notificationsInFlight
        }

        const name = normalizeScreen(screen)
        const now = Date.now()
        return {
            results: this.inbox.filter(
                (notification) =>
                    !this.pendingConsumes.includes(notification.id) &&
                    !(notification.expiresAt && Date.parse(notification.expiresAt) <= now) &&
                    notification.content.screens.some(
                        (candidate) => normalizeScreen(candidate) === name
                    )
            ),
        }
    }

    private async fetchNotifications(): Promise<Page<PostlesNotification>> {
        const generation = this.inboxGeneration
        const user = this.currentUser()
        this.consumedDuringFetch.clear()
        this.inboxStale = false

        const results: PostlesNotification[] = []
        let page: Page<any> = { results: [] }
        try {
            if (this.pendingConsumes.length) await this.retryPendingConsumes(user)

            let cursor: string | undefined
            do {
                const path = cursor
                    ? `notifications?cursor=${encodeURIComponent(cursor)}`
                    : 'notifications'
                page = await this.network.get<Page<any>>(path, user)
                results.push(...(page.results ?? []).map(toNotification))
                cursor = page.nextCursor
            } while (cursor && results.length < inAppCacheLimit)
        } catch (error) {
            this.inboxStale = true
            throw error
        }

        if (generation === this.inboxGeneration) {
            this.inbox = results
                .filter(
                    ({ id }) =>
                        !this.pendingConsumes.includes(id) && !this.consumedDuringFetch.has(id)
                )
                .slice(0, inAppCacheLimit)
            this.inboxFetchedAt = Date.now()
            await this.storage.setInbox(this.inbox, this.inboxFetchedAt)
        }

        return { ...page, results }
    }

    private async retryPendingConsumes(user: Alias): Promise<void> {
        const generation = this.inboxGeneration
        const attempts = await Promise.allSettled(
            this.pendingConsumes.map(async (id) => {
                await this.network.put(`notifications/${id}`, user)
                return id
            })
        )
        if (generation !== this.inboxGeneration) return

        const sent = attempts.flatMap((attempt) =>
            attempt.status === 'fulfilled' ? [attempt.value] : []
        )
        this.pendingConsumes = this.pendingConsumes.filter((id) => !sent.includes(id))
        await this.storage.setPendingConsumes(this.pendingConsumes)
    }

    /** Mark a notification as read; it leaves the cache at once and a failed request is retried on the next fetch. */
    async consume(notification: PostlesNotification): Promise<void> {
        const generation = this.inboxGeneration
        this.consumedDuringFetch.add(notification.id)
        this.inbox = this.inbox.filter((cached) => cached.id !== notification.id)
        await this.storage.setInbox(this.inbox, this.inboxFetchedAt)

        try {
            await this.network.put(`notifications/${notification.id}`, this.currentUser())
        } catch (error) {
            if (
                generation === this.inboxGeneration &&
                !this.pendingConsumes.includes(notification.id)
            ) {
                this.pendingConsumes = [...this.pendingConsumes, notification.id]
                await this.storage.setPendingConsumes(this.pendingConsumes)
            }
            throw error
        }
    }

    onInAppRefresh(listener: (options: InAppRefreshOptions) => void): () => void {
        this.inAppRefreshListeners.add(listener)
        return () => {
            this.inAppRefreshListeners.delete(listener)
        }
    }

    /** Ask mounted `useInAppMessages` hooks to check for messages, once per 30 seconds unless `fresh`. */
    requestInAppRefresh(options: InAppRefreshOptions = {}): boolean {
        const fresh = options.fresh === true
        const elapsed = Date.now() - this.lastInAppFetch
        if (!fresh && elapsed >= 0 && elapsed < inAppFetchThrottleMs) return false

        this.inAppRefreshListeners.forEach((listener) => listener({ fresh }))
        return true
    }

    /** Returns true when the push came from Postles; a silent in-app push skips the 30 second limit. */
    handlePushNotification(data?: Record<string, any> | null): boolean {
        if (!data || data.postles === undefined) return false

        this.inboxStale = true
        this.requestInAppRefresh({ fresh: isSilentInAppPush(data) })
        return true
    }

    /**
     * Fetch the current user's topic preferences as a flat list, including the
     * per-channel master switches (`kind: 'channel'`). Pass the `nextCursor`
     * from a previous page to fetch the next page.
     */
    async getTopics(cursor?: string): Promise<Page<Topic>> {
        const path = cursor
            ? `subscriptions?cursor=${encodeURIComponent(cursor)}`
            : 'subscriptions'

        const page = await this.network.get<Page<any>>(path, this.currentUser())
        return {
            ...page,
            results: (page.results ?? []).map(toTopic),
        }
    }

    /**
     * Fetch the current user's topic preferences grouped into channels, the
     * shape a preference center screen renders.
     */
    async getTopicChannels(): Promise<TopicChannel[]> {
        const body = await this.network.get<{ channels?: any[] }>(
            'subscriptions/channels',
            this.currentUser()
        )
        return (body.channels ?? []).map(toTopicChannel)
    }

    /**
     * Update a single topic preference for the current user. Throws a
     * `PostlesError` with code 4004 when the channel can only be turned back
     * on from the handset.
     */
    async setTopic(subscriptionId: number, state: TopicUpdate['state']): Promise<void> {
        await this.network.put(`subscriptions/${subscriptionId}`, {
            ...this.currentUser(),
            state,
        })
    }

    /**
     * Update up to 100 topic preferences in one request, applied together so a
     * whole screen saves at once. Refused entirely, with a `PostlesError` of
     * code 4004, if any update turns a handset-locked channel back on.
     */
    async setTopics(updates: TopicUpdate[]): Promise<void> {
        if (!updates.length) return

        await this.network.put(
            'subscriptions',
            updates.map((update) => ({
                subscription_id: update.subscriptionId,
                state: update.state,
            })),
            this.currentUser()
        )
    }

    /**
     * Subscribe the current user to a single topic.
     */
    async subscribeTopic(subscriptionId: number): Promise<void> {
        await this.setTopic(subscriptionId, 'subscribed')
    }

    /**
     * Unsubscribe the current user from a single topic.
     */
    async unsubscribeTopic(subscriptionId: number): Promise<void> {
        await this.setTopic(subscriptionId, 'unsubscribed')
    }

    /**
     * @deprecated Use {@link Postles.getTopics}. A topic the user has never
     * chosen (`not_opted_in`) is reported here as `'unsubscribed'`.
     */
    async getSubscriptions(cursor?: string): Promise<Page<SubscriptionPreference>> {
        const page = await this.getTopics(cursor)
        return {
            ...page,
            results: page.results.map((topic) => ({
                subscriptionId: topic.subscriptionId,
                name: topic.name,
                channel: topic.channel,
                state: topic.state === 'subscribed' ? 'subscribed' : 'unsubscribed',
            })),
        }
    }

    /**
     * @deprecated Use {@link Postles.setTopic}.
     */
    async setSubscription(subscriptionId: number, state: SubscriptionState): Promise<void> {
        await this.setTopic(subscriptionId, state)
    }

    /**
     * @deprecated Use {@link Postles.subscribeTopic}.
     */
    async subscribe(subscriptionId: number): Promise<void> {
        await this.subscribeTopic(subscriptionId)
    }

    /**
     * @deprecated Use {@link Postles.unsubscribeTopic}.
     */
    async unsubscribe(subscriptionId: number): Promise<void> {
        await this.unsubscribeTopic(subscriptionId)
    }

    /**
     * Check if a URL is a Postles deep link.
     */
    isPostlesDeepLink(url: string): boolean {
        return url.startsWith(`${this.config.urlEndpoint}/c`)
    }

    /**
     * Handle a Postles deep link.
     *
     * Registers the click with the Postles API and opens the destination
     * URL via Linking.openURL. Returns the redirect URL, or null if the
     * URL is not a Postles deep link.
     */
    handleDeepLink(url: string): string | null {
        if (!this.isPostlesDeepLink(url)) return null

        try {
            const parsed = new URL(url)
            const redirect = parsed.searchParams.get('r')
            if (!redirect) return null

            const decoded = decodeURIComponent(redirect)

            // Fire the click tracking request (fire-and-forget)
            fetch(url, { method: 'GET' }).catch(() => {})

            // Open the redirect URL
            Linking.openURL(decoded).catch(() => {})

            return decoded
        } catch {
            return null
        }
    }

    /**
     * Reset the session.
     *
     * Generates a new anonymous ID and clears the external ID.
     * Use this on user logout.
     */
    async reset(): Promise<void> {
        const newAnonymousId = generateUUID()
        this.anonymousId = newAnonymousId
        this.externalId = null

        await this.clearInbox()
        await this.storage.setAnonymousId(newAnonymousId)
        await this.storage.setExternalId(null)
    }

    getAnonymousId(): string {
        return this.anonymousId
    }

    getExternalId(): string | null {
        return this.externalId
    }

    private async setExternalId(externalId: string): Promise<void> {
        if (externalId !== this.externalId) await this.clearInbox()
        this.externalId = externalId
        await this.storage.setExternalId(externalId)
    }

    private async clearInbox(): Promise<void> {
        this.inboxGeneration++
        this.inbox = []
        this.inboxFetchedAt = 0
        this.inboxStale = true
        this.pendingConsumes = []
        await this.storage.clearInbox()
    }

    private currentUser(): Alias {
        return {
            anonymous_id: this.anonymousId,
            external_id: this.externalId ?? undefined,
        }
    }

    private async postEvent(event: Event, retries = 3): Promise<void> {
        try {
            await this.network.post('events', [event])
        } catch (error) {
            if (retries > 0) {
                await this.postEvent(event, retries - 1)
            }
        }
    }
}
