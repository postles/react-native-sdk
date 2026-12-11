import { beforeEach, describe, expect, it, vi } from 'vitest'

const hookEnv = vi.hoisted(() => ({
    appStateListeners: [] as ((state: string) => void)[],
    postles: null as unknown,
}))

vi.mock('react-native', () => ({
    Linking: { openURL: vi.fn() },
    Platform: { OS: 'ios' },
    NativeModules: {},
    AppState: {
        addEventListener: (_: string, listener: (state: string) => void) => {
            hookEnv.appStateListeners.push(listener)
            return { remove: vi.fn() }
        },
    },
}))

vi.mock('@react-native-async-storage/async-storage', () => ({
    default: {
        getItem: vi.fn(async () => null),
        setItem: vi.fn(async () => {}),
        removeItem: vi.fn(async () => {}),
    },
}))

// No React renderer is installed, so the hook runs once with effects applied synchronously.
vi.mock('react', () => ({
    useState: (initial: unknown) => [initial, () => {}],
    useRef: (current: unknown) => ({ current }),
    useCallback: (fn: unknown) => fn,
    useEffect: (effect: () => void) => {
        effect()
    },
}))

vi.mock('../hooks/usePostles', () => ({ usePostles: () => hookEnv.postles }))

const { Postles } = await import('../Postles')
const { useInAppMessages } = await import('../hooks/useInAppMessages')

const notificationsPage = {
    results: [
        { id: 1, content_type: 'html', content: { title: 'One' } },
        { id: 2, content_type: 'html', content: { title: 'Two' } },
    ],
}

const mockNetwork = (page: unknown = notificationsPage) => {
    const pending: (() => void)[] = []
    const fetchMock = vi.fn(
        (url: string) =>
            new Promise<Response>((resolve) => {
                const respond = () =>
                    resolve(
                        new Response(JSON.stringify(page), {
                            status: 200,
                            headers: { 'Content-Type': 'application/json' },
                        })
                    )
                if (url.endsWith('/notifications')) pending.push(respond)
                else respond()
            })
    )
    vi.stubGlobal('fetch', fetchMock)

    const notificationRequests = () =>
        fetchMock.mock.calls.filter(([url]) => url.endsWith('/notifications')).length
    const settleAll = async () => {
        while (pending.length) {
            pending.shift()!()
            await new Promise((resolve) => setTimeout(resolve, 0))
        }
    }
    return { notificationRequests, settleAll }
}

const createSdk = () =>
    Postles.create({
        apiKey: 'public-key',
        urlEndpoint: 'https://postles.test',
    })

const silentPush = { postles: 'true', check_in_app_messages: 'true' }

describe('in-app push', () => {
    beforeEach(() => {
        vi.unstubAllGlobals()
        hookEnv.appStateListeners.length = 0
    })

    it('fetches on every silent in-app push, even within 30 seconds', async () => {
        mockNetwork()
        const postles = await createSdk()
        const listener = vi.fn()
        postles.onInAppRefresh(listener)

        postles.getNotifications()
        expect(postles.handlePushNotification(silentPush)).toBe(true)
        postles.handlePushNotification(silentPush)

        expect(listener).toHaveBeenCalledTimes(2)
        expect(listener).toHaveBeenLastCalledWith({ fresh: true })
    })

    it('keeps ordinary Postles pushes to one check per 30 seconds', async () => {
        mockNetwork()
        const postles = await createSdk()
        const listener = vi.fn(() => {
            postles.getNotifications()
        })
        postles.onInAppRefresh(listener)

        postles.handlePushNotification({ postles: 'true' })
        postles.handlePushNotification({ postles: 'true' })

        expect(listener).toHaveBeenCalledTimes(1)
    })

    it('ignores a push without the postles key', async () => {
        const postles = await createSdk()
        const listener = vi.fn()
        postles.onInAppRefresh(listener)

        expect(postles.handlePushNotification({ check_in_app_messages: 'true' })).toBe(false)
        expect(listener).not.toHaveBeenCalled()
    })

    it('treats a raw APNs content-available payload as silent only without an alert', async () => {
        const postles = await createSdk()
        const listener = vi.fn()
        postles.onInAppRefresh(listener)

        postles.handlePushNotification({ postles: 'true', aps: { 'content-available': 1 } })
        postles.handlePushNotification({
            postles: 'true',
            aps: { 'content-available': 1, alert: { title: 'Hi' } },
        })

        expect(listener.mock.calls).toEqual([[{ fresh: true }], [{ fresh: false }]])
    })

    it('runs one follow-up fetch for silent pushes that land mid-fetch', async () => {
        for (const pushes of [1, 3]) {
            const network = mockNetwork()
            const postles = await createSdk()
            postles.onInAppRefresh((options) => {
                postles.getNotifications(options)
            })

            postles.getNotifications()
            for (let i = 0; i < pushes; i++) postles.handlePushNotification(silentPush)
            await network.settleAll()

            expect(network.notificationRequests()).toBe(2)
        }
    })

    it('shows silent in-app pushes through onNew when autoShow is off', async () => {
        const network = mockNetwork()
        const postles = await createSdk()
        hookEnv.postles = postles
        const onNew = vi.fn(() => 'skip' as const)

        useInAppMessages({ autoShow: false, onNew })
        hookEnv.appStateListeners.forEach((listener) => listener('active'))
        expect(network.notificationRequests()).toBe(0)

        postles.handlePushNotification(silentPush)
        await network.settleAll()

        expect(network.notificationRequests()).toBe(1)
        expect(onNew).toHaveBeenCalledTimes(2)
    })

    it('shows only the hook screen notifications after a silent push', async () => {
        const network = mockNetwork({
            results: [
                { id: 1, content_type: 'html', content: { title: 'Home', screens: ['home'] } },
                { id: 2, content_type: 'html', content: { title: 'Profile', screens: ['profile'] } },
            ],
        })
        const postles = await createSdk()
        hookEnv.postles = postles
        const onNew = vi.fn(() => 'skip' as const)

        useInAppMessages({ autoShow: false, screen: 'home', onNew })
        postles.handlePushNotification(silentPush)
        await network.settleAll()

        expect(onNew.mock.calls).toEqual([[expect.objectContaining({ id: 1 })]])
    })
    it('fetches on the next screen lookup after a return to the foreground with autoShow off', async () => {
        const network = mockNetwork()
        const postles = await createSdk()
        hookEnv.postles = postles
        useInAppMessages({ autoShow: false, screen: 'home' })
        const filled = postles.getNotifications()
        await network.settleAll()
        await filled

        postles.getNotifications({ screen: 'home' })
        expect(network.notificationRequests()).toBe(1)

        hookEnv.appStateListeners.forEach((listener) => listener('active'))
        postles.getNotifications({ screen: 'home' })
        expect(network.notificationRequests()).toBe(2)
        await network.settleAll()
    })
})
