import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => new Map<string, string>())

vi.mock('react-native', () => ({
    Linking: { openURL: vi.fn() },
    Platform: { OS: 'ios' },
    NativeModules: {},
    AppState: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
}))

vi.mock('@react-native-async-storage/async-storage', () => ({
    default: {
        getItem: vi.fn(async (key: string) => store.get(key) ?? null),
        setItem: vi.fn(async (key: string, value: string) => {
            store.set(key, value)
        }),
        removeItem: vi.fn(async (key: string) => {
            store.delete(key)
        }),
    },
}))

const { Postles } = await import('../Postles')

const item = (id: number, screens?: string[], expiresAt?: string) => ({
    id,
    content_type: 'html',
    content: { title: `Message ${id}`, ...(screens ? { screens } : {}) },
    expires_at: expiresAt,
})

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    })

const mockNetwork = (pages: Record<string, unknown>, failPuts = false) => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') return failPuts ? json({}, 500) : json({})
        const path = url.split('/api/client/')[1]
        return json(pages[path] ?? { results: [] })
    })
    vi.stubGlobal('fetch', fetchMock)

    const calls = () =>
        fetchMock.mock.calls.map(
            ([url, init]) => `${init?.method} ${url.split('/api/client/')[1]}`
        )
    return { fetchMock, calls }
}

const createSdk = (inAppCacheMaxAgeMs?: number) =>
    Postles.create({
        apiKey: 'public-key',
        urlEndpoint: 'https://postles.test',
        inAppCacheMaxAgeMs,
    })

const filledSdk = async (inAppCacheMaxAgeMs?: number) => {
    const network = mockNetwork({ notifications: { results: [item(1, ['home'])] } })
    const postles = await createSdk(inAppCacheMaxAgeMs)
    await postles.getNotifications()
    network.fetchMock.mockClear()
    return { postles, network }
}

const ids = (page: { results: { id: number }[] }) =>
    page.results.map((notification) => notification.id)

describe('in-app cache', () => {
    beforeEach(() => {
        vi.unstubAllGlobals()
        store.clear()
    })

    it('answers a screen lookup from a fresh cache without a request', async () => {
        const network = mockNetwork({
            notifications: {
                results: [item(1, ['home']), item(2, ['profile']), item(3, ['Home', 'profile'])],
            },
        })
        const postles = await createSdk()
        await postles.getNotifications()
        network.fetchMock.mockClear()

        const page = await postles.getNotifications({ screen: 'Home' })

        expect(network.fetchMock).not.toHaveBeenCalled()
        expect(ids(page)).toEqual([1, 3])
    })

    it('leaves unscoped notifications out of screen lookups only', async () => {
        mockNetwork({ notifications: { results: [item(1), item(2, [])] } })
        const postles = await createSdk()

        expect(ids(await postles.getNotifications({ screen: 'home' }))).toEqual([])
        expect(ids(await postles.getNotifications())).toEqual([1, 2])
    })

    it('does not return an expired cached notification', async () => {
        mockNetwork({
            notifications: {
                results: [
                    item(1, ['home'], '2000-01-01T00:00:00Z'),
                    item(2, ['home'], '2999-01-01T00:00:00Z'),
                ],
            },
        })
        const postles = await createSdk()

        expect(ids(await postles.getNotifications({ screen: 'home' }))).toEqual([2])
    })

    it('hides a consumed notification when the PUT fails and retries it on the next fetch', async () => {
        const pages = { notifications: { results: [item(1, ['home']), item(2, ['home'])] } }
        mockNetwork(pages, true)
        const postles = await createSdk()
        const [first] = (await postles.getNotifications({ screen: 'home' })).results

        await expect(postles.consume(first)).rejects.toThrow()
        expect(ids(await postles.getNotifications({ screen: 'home' }))).toEqual([2])

        const retried = mockNetwork(pages)
        await postles.getNotifications({ screen: 'home', fresh: true })
        expect(retried.calls()).toEqual(['PUT notifications/1', 'GET notifications'])
    })

    it('empties the cache on reset', async () => {
        mockNetwork({ notifications: { results: [item(1, ['home'])] } })
        const postles = await createSdk()
        await postles.getNotifications()

        await postles.reset()
        expect(store.has('@postles/inbox')).toBe(false)

        const after = mockNetwork({})
        expect(ids(await postles.getNotifications({ screen: 'home' }))).toEqual([])
        expect(after.calls()).toEqual(['GET notifications'])
    })

    it('follows nextCursor so both pages land in the cache', async () => {
        const network = mockNetwork({
            notifications: { results: [item(1, ['home'])], nextCursor: 'page 2' },
            'notifications?cursor=page%202': { results: [item(2, ['home'])] },
        })
        const postles = await createSdk()

        expect(ids(await postles.getNotifications({ screen: 'home' }))).toEqual([1, 2])
        expect(network.calls()).toEqual(['GET notifications', 'GET notifications?cursor=page%202'])
        const cached = JSON.parse(store.get('@postles/inbox')!) as { id: number }[]
        expect(cached.map((notification) => notification.id)).toEqual([1, 2])
    })
    it('fetches on the first screen lookup after a launch', async () => {
        const { network } = await filledSdk()
        const relaunched = await createSdk()

        await relaunched.getNotifications({ screen: 'home' })

        expect(network.calls()).toEqual(['GET notifications'])
    })

    it('fetches on the next screen lookup after any Postles push', async () => {
        const { postles, network } = await filledSdk()
        await postles.getNotifications({ screen: 'home' })
        expect(network.fetchMock).not.toHaveBeenCalled()

        postles.handlePushNotification({ postles: 'true' })
        await postles.getNotifications({ screen: 'home' })

        expect(network.calls()).toEqual(['GET notifications'])
    })

    it('honours a configured max age', async () => {
        const start = Date.now()
        const { postles, network } = await filledSdk(60_000)
        const now = vi.spyOn(Date, 'now')

        now.mockReturnValue(start + 59_000)
        await postles.getNotifications({ screen: 'home' })
        expect(network.fetchMock).not.toHaveBeenCalled()

        now.mockReturnValue(start + 61_000)
        await postles.getNotifications({ screen: 'home' })
        expect(network.calls()).toEqual(['GET notifications'])
        now.mockRestore()
    })
    it('makes a second screen lookup after a push wait for the fetch the first one started', async () => {
        const { postles } = await filledSdk()
        const network = mockNetwork({
            notifications: { results: [item(1, ['home']), item(2, ['profile'])] },
        })

        postles.handlePushNotification({ postles: 'true' })
        const [, profile] = await Promise.all([
            postles.getNotifications({ screen: 'home' }),
            postles.getNotifications({ screen: 'profile' }),
        ])

        expect(ids(profile)).toEqual([2])
        expect(network.calls()).toEqual(['GET notifications'])
    })
})
