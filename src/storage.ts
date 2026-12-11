import AsyncStorage from '@react-native-async-storage/async-storage'
import type { PostlesNotification } from './models'

const KEYS = {
    ANONYMOUS_ID: '@postles/anonymousId',
    EXTERNAL_ID: '@postles/externalId',
    DEVICE_ID: '@postles/deviceId',
    INBOX: '@postles/inbox',
    INBOX_FETCHED_AT: '@postles/inboxFetchedAt',
    PENDING_CONSUMES: '@postles/pendingConsumes',
} as const

const readJson = async <T>(key: string, fallback: T): Promise<T> => {
    const raw = await AsyncStorage.getItem(key)
    if (!raw) return fallback
    try {
        return JSON.parse(raw) as T
    } catch {
        return fallback
    }
}

export class PostlesStorage {
    async getAnonymousId(): Promise<string | null> {
        return AsyncStorage.getItem(KEYS.ANONYMOUS_ID)
    }

    async setAnonymousId(id: string): Promise<void> {
        await AsyncStorage.setItem(KEYS.ANONYMOUS_ID, id)
    }

    async getExternalId(): Promise<string | null> {
        return AsyncStorage.getItem(KEYS.EXTERNAL_ID)
    }

    async setExternalId(id: string | null): Promise<void> {
        if (id === null) {
            await AsyncStorage.removeItem(KEYS.EXTERNAL_ID)
        } else {
            await AsyncStorage.setItem(KEYS.EXTERNAL_ID, id)
        }
    }

    async getDeviceId(): Promise<string | null> {
        return AsyncStorage.getItem(KEYS.DEVICE_ID)
    }

    async setDeviceId(id: string): Promise<void> {
        await AsyncStorage.setItem(KEYS.DEVICE_ID, id)
    }

    async getInbox(): Promise<PostlesNotification[]> {
        return readJson(KEYS.INBOX, [])
    }

    async getInboxFetchedAt(): Promise<number> {
        return Number(await AsyncStorage.getItem(KEYS.INBOX_FETCHED_AT)) || 0
    }

    async setInbox(notifications: PostlesNotification[], fetchedAt: number): Promise<void> {
        await AsyncStorage.setItem(KEYS.INBOX, JSON.stringify(notifications))
        await AsyncStorage.setItem(KEYS.INBOX_FETCHED_AT, String(fetchedAt))
    }

    async getPendingConsumes(): Promise<number[]> {
        return readJson(KEYS.PENDING_CONSUMES, [])
    }

    async setPendingConsumes(ids: number[]): Promise<void> {
        await AsyncStorage.setItem(KEYS.PENDING_CONSUMES, JSON.stringify(ids))
    }

    async clearInbox(): Promise<void> {
        await AsyncStorage.removeItem(KEYS.INBOX)
        await AsyncStorage.removeItem(KEYS.INBOX_FETCHED_AT)
        await AsyncStorage.removeItem(KEYS.PENDING_CONSUMES)
    }

    async clearAll(): Promise<void> {
        await AsyncStorage.removeItem(KEYS.ANONYMOUS_ID)
        await AsyncStorage.removeItem(KEYS.EXTERNAL_ID)
        await AsyncStorage.removeItem(KEYS.DEVICE_ID)
        await this.clearInbox()
    }
}
