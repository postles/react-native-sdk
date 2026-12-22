import { Linking } from 'react-native'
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
    private identityChangeListeners = new Set<() => void>()
    private notificationsInFlight: Promise<Page<PostlesNotification>> | null = null
    private notificationsQueued: Promise<Page<PostlesNotification>> | null = null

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

        return new Postles(config, anonId, devId, externalId)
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
        const previousId = this.externalId

        // Auto-alias when transitioning from anonymous to known
        if (!this.externalId && params.id) {
            await this.alias(this.anonymousId, params.id)
        }

        this.externalId = params.id
        await this.storage.setExternalId(params.id)
        if (previousId && previousId !== params.id) this.emitIdentityChange()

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
        this.externalId = externalId
        await this.storage.setExternalId(externalId)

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

    /** Fetch in-app notifications; with `fresh`, refetch after any request already running. */
    getNotifications(options: InAppRefreshOptions = {}): Promise<Page<PostlesNotification>> {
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

    private async fetchNotifications(): Promise<Page<PostlesNotification>> {
        const page = await this.network.get<Page<any>>('notifications', this.currentUser())
        return {
            ...page,
            results: (page.results ?? []).map((item) => ({
                id: item.id,
                contentType: item.content_type,
                content: {
                    ...item.content,
                    readOnShow: item.content?.read_on_show,
                },
                readAt: item.read_at,
                expiresAt: item.expires_at,
            })),
        }
    }

    /**
     * Mark a notification as read/consumed.
     */
    async consume(notification: PostlesNotification): Promise<void> {
        await this.network.put(`notifications/${notification.id}`, this.currentUser())
    }

    onInAppRefresh(listener: (options: InAppRefreshOptions) => void): () => void {
        this.inAppRefreshListeners.add(listener)
        return () => {
            this.inAppRefreshListeners.delete(listener)
        }
    }

    onIdentityChange(listener: () => void): () => void {
        this.identityChangeListeners.add(listener)
        return () => {
            this.identityChangeListeners.delete(listener)
        }
    }

    private emitIdentityChange(): void {
        this.notificationsInFlight = null
        this.notificationsQueued = null
        this.identityChangeListeners.forEach((listener) => listener())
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
     * URL via Linking.openURL when it is `https` or in `allowedSchemes`.
     * Returns the opened URL, or null otherwise.
     */
    handleDeepLink(url: string): string | null {
        if (!this.isPostlesDeepLink(url)) return null

        try {
            const encoded = new URL(url).searchParams.get('r')
            if (!encoded) return null

            // The backend encodes `r` before setting it as a query param, so it arrives encoded twice.
            const redirect = decodeURIComponent(encoded)
            if (!this.isAllowedRedirect(redirect)) return null

            fetch(url, { method: 'GET' }).catch(() => {})
            Linking.openURL(redirect).catch(() => {})

            return redirect
        } catch {
            return null
        }
    }

    private isAllowedRedirect(redirect: string): boolean {
        const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(redirect)?.[1].toLowerCase()
        if (!scheme) return false
        if (scheme === 'https') return true
        return (this.config.allowedSchemes ?? []).some(
            (allowed) => allowed.toLowerCase().replace(/:$/, '') === scheme
        )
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

        this.emitIdentityChange()

        await this.storage.setAnonymousId(newAnonymousId)
        await this.storage.setExternalId(null)
    }

    getAnonymousId(): string {
        return this.anonymousId
    }

    getExternalId(): string | null {
        return this.externalId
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
