import { useState, useEffect, useCallback, useRef } from 'react'
import { AppState } from 'react-native'
import type {
    PostlesNotification,
    InAppAction,
    InAppDisplayState,
    InAppRefreshOptions,
} from '../models'
import { usePostles } from './usePostles'

export interface UseInAppMessagesOptions {
    /** Fetch and show on mount, foreground and push; silent in-app pushes show even when false. Default: true */
    autoShow?: boolean
    /** Apply dark mode CSS class to HTML notifications. Default: false */
    useDarkMode?: boolean
    /** Called when a user triggers an action in the notification */
    onAction?: (
        action: InAppAction,
        context: Record<string, any>,
        notification: PostlesNotification
    ) => void
    /** Called when an error occurs fetching or displaying notifications */
    onError?: (error: Error) => void
    /** Called when a notification is displayed */
    onDisplay?: (notification: PostlesNotification) => void
    /**
     * Called for each new notification to decide how to handle it.
     * Return 'show' to display, 'skip' to skip, or 'consume' to mark as read.
     * Default: always returns 'show'
     */
    onNew?: (notification: PostlesNotification) => InAppDisplayState
}

export interface UseInAppMessagesResult {
    /** The notification currently being displayed, or null */
    currentNotification: PostlesNotification | null
    /** Whether the in-app message modal is visible */
    visible: boolean
    /** Dismiss the current notification */
    dismiss: () => void
    /** Refresh notifications from the server */
    refresh: () => void
}

export function useInAppMessages(
    options: UseInAppMessagesOptions = {}
): UseInAppMessagesResult {
    const { autoShow = true } = options

    const postles = usePostles()

    // Hosts pass these as inline closures; a changing identity would re-run the fetch effects.
    const callbacks = useRef(options)
    useEffect(() => {
        callbacks.current = options
    })

    const [currentNotification, setCurrentNotification] =
        useState<PostlesNotification | null>(null)
    const [visible, setVisible] = useState(false)
    const notificationQueue = useRef<PostlesNotification[]>([])
    const currentRef = useRef<PostlesNotification | null>(null)
    const visibleRef = useRef(false)
    const identityGeneration = useRef(0)

    useEffect(() => {
        visibleRef.current = visible
    }, [visible])

    const showNext = useCallback(() => {
        const next = notificationQueue.current.shift()
        currentRef.current = next ?? null
        if (next) {
            setCurrentNotification(next)
            setVisible(true)
            visibleRef.current = true
        } else {
            setCurrentNotification(null)
            setVisible(false)
            visibleRef.current = false
        }
    }, [])

    const processNotifications = useCallback(
        async (notifications: PostlesNotification[]) => {
            if (!postles) return

            for (const notification of notifications) {
                const alreadyPending =
                    currentRef.current?.id === notification.id ||
                    notificationQueue.current.some((queued) => queued.id === notification.id)
                if (alreadyPending) continue

                const state = callbacks.current.onNew?.(notification) ?? 'show'

                switch (state) {
                    case 'show':
                        notificationQueue.current.push(notification)
                        break
                    case 'consume':
                        try {
                            await postles.consume(notification)
                        } catch (err) {
                            callbacks.current.onError?.(
                                err instanceof Error
                                    ? err
                                    : new Error(String(err))
                            )
                        }
                        break
                    case 'skip':
                        continue
                }
            }

            if (!visibleRef.current && notificationQueue.current.length > 0) {
                showNext()
            }
        },
        [postles, showNext]
    )

    const refresh = useCallback((options?: InAppRefreshOptions) => {
        if (!postles) return

        const generation = identityGeneration.current
        postles
            .getNotifications({ fresh: options?.fresh === true })
            .then((page) => {
                if (generation === identityGeneration.current) {
                    return processNotifications(page.results)
                }
            })
            .catch((err) => {
                callbacks.current.onError?.(
                    err instanceof Error ? err : new Error(String(err))
                )
            })
    }, [postles, processNotifications])

    const dismiss = useCallback(() => {
        if (!postles || !currentNotification) return

        postles.consume(currentNotification).catch(() => {})
        setVisible(false)
        visibleRef.current = false
        setTimeout(showNext, 100)
    }, [postles, currentNotification, showNext])

    useEffect(() => {
        if (autoShow && postles) {
            refresh()
        }
    }, [autoShow, postles, refresh])

    useEffect(() => {
        if (!postles) return

        return postles.onInAppRefresh((options) => {
            if (autoShow || options.fresh) refresh(options)
        })
    }, [autoShow, postles, refresh])

    useEffect(() => {
        if (!postles) return

        return postles.onIdentityChange(() => {
            identityGeneration.current += 1
            notificationQueue.current = []
            showNext()
        })
    }, [postles, showNext])

    useEffect(() => {
        if (!autoShow || !postles) return

        const subscription = AppState.addEventListener('change', (state) => {
            if (state === 'active') postles.requestInAppRefresh()
        })
        return () => subscription.remove()
    }, [autoShow, postles])

    return {
        currentNotification,
        visible,
        dismiss,
        refresh,
    }
}
