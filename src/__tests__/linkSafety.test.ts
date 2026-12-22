import { describe, expect, it, vi } from 'vitest'

vi.mock('react-native', () => ({
    Linking: { openURL: vi.fn(async () => {}) },
    Platform: { OS: 'ios' },
    NativeModules: {},
    StyleSheet: { create: (styles: unknown) => styles },
}))

vi.mock('@react-native-async-storage/async-storage', () => ({
    default: {
        getItem: vi.fn(async () => null),
        setItem: vi.fn(async () => {}),
        removeItem: vi.fn(async () => {}),
    },
}))

const { Linking } = await import('react-native')
const { Postles } = await import('../Postles')
const { shouldStartInAppLoad } = await import('../components/InAppMessage')
const { generateUUID } = await import('../utils')

describe('link safety', () => {
    it('does not open a deep link redirect to another app scheme', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response()))
        const postles = await Postles.create({ apiKey: 'public-key', urlEndpoint: 'https://host' })

        expect(postles.handleDeepLink('https://host/c?r=otherapp%253A%252F%252Fpay')).toBeNull()
        expect(Linking.openURL).not.toHaveBeenCalled()
    })

    it('opens an https deep link redirect encoded the way the backend sends it', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response()))
        const postles = await Postles.create({ apiKey: 'public-key', urlEndpoint: 'https://host' })

        expect(postles.handleDeepLink('https://host/c?r=https%253A%252F%252Fshop.com%252Fa')).toBe(
            'https://shop.com/a'
        )
        expect(Linking.openURL).toHaveBeenCalledWith('https://shop.com/a')
        vi.mocked(Linking.openURL).mockClear()
    })

    it('blocks non-https schemes and https requests outside the top frame in the in-app WebView', () => {
        const onActionUrl = vi.fn()
        const shouldStart = (request: { url: string; isTopFrame: boolean; navigationType: string }) =>
            shouldStartInAppLoad(request, onActionUrl)

        const blocked = ['intent://scan#Intent;end', 'data:text/html,hi', 'javascript:alert(1)', 'content://x/y']
        for (const url of blocked) {
            expect(shouldStart({ url, isTopFrame: true, navigationType: 'click' })).toBe(false)
        }
        expect(
            shouldStart({ url: 'https://example.com', isTopFrame: false, navigationType: 'click' })
        ).toBe(false)
        expect(Linking.openURL).not.toHaveBeenCalled()
        expect(onActionUrl).not.toHaveBeenCalled()
    })

    it('generates ids with crypto.getRandomValues when it exists', () => {
        const getRandomValues = vi.fn()
        vi.stubGlobal('crypto', { getRandomValues })

        generateUUID()

        expect(getRandomValues).toHaveBeenCalled()
        vi.unstubAllGlobals()
    })
})
