import React, { useCallback, useRef, useEffect } from 'react'
import { Modal, StyleSheet, Linking, Platform } from 'react-native'
import type {
    PostlesNotification,
    InAppAction,
    HtmlNotificationContent,
} from '../models'

let WebView: any = null
try {
    WebView = require('react-native-webview').WebView
} catch {
    // react-native-webview not installed
}

interface InAppMessageProps {
    notification: PostlesNotification
    visible: boolean
    useDarkMode?: boolean
    onDismiss: (notification: PostlesNotification) => void
    onAction?: (
        action: InAppAction,
        context: Record<string, any>,
        notification: PostlesNotification
    ) => void
    onError?: (error: Error) => void
    onDisplay?: (notification: PostlesNotification) => void
}

const INJECTED_JS = `
(function() {
    window.dismiss = function() {
        window.ReactNativeWebView.postMessage(JSON.stringify({ action: 'dismiss' }));
    };
    window.trigger = function(obj) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ action: 'custom', context: obj || {} }));
    };
    true;
})();
`

const ACTION_SCHEME = /^(postles|parcelvoy):\/\//i

const isActionUrl = (url: string) => ACTION_SCHEME.test(url)

export interface LoadRequest {
    url: string
    isTopFrame?: boolean
    navigationType?: string
}

const isTopFrameClick = (request: LoadRequest) =>
    request.isTopFrame !== false &&
    (Platform.OS !== 'ios' || request.navigationType === 'click')

export function shouldStartInAppLoad(
    request: LoadRequest,
    onActionUrl: (url: string) => void
): boolean {
    const url = request.url
    if (url === 'about:blank') return true

    if (isActionUrl(url)) {
        onActionUrl(url)
    } else if (url.startsWith('https://') && isTopFrameClick(request)) {
        Linking.openURL(url).catch(() => {})
    }
    return false
}

const DARK_MODE_JS = `
document.documentElement.classList.add('darkMode');
true;
`

const LIGHT_MODE_JS = `
document.documentElement.classList.remove('darkMode');
true;
`

export function InAppMessage({
    notification,
    visible,
    useDarkMode = false,
    onDismiss,
    onAction,
    onError,
    onDisplay,
}: InAppMessageProps) {
    // Guard against double-dismiss: both onShouldStartLoadWithRequest and
    // onNavigationStateChange can fire for the same postles:// URL on Android
    // (onPageStarted fires before shouldOverrideUrlLoading blocks the navigation).
    const dismissedRef = useRef(false)
    useEffect(() => {
        dismissedRef.current = false
    }, [notification])

    const handlePostlesUrl = useCallback(
        (url: string) => {
            if (url.replace(ACTION_SCHEME, '') === 'dismiss') {
                if (!dismissedRef.current) {
                    dismissedRef.current = true
                    onDismiss(notification)
                }
            } else {
                onAction?.('custom', { url }, notification)
            }
        },
        [notification, onDismiss, onAction]
    )

    // All hooks must be called unconditionally before any early returns
    const handleMessage = useCallback(
        (event: { nativeEvent: { data: string } }) => {
            try {
                const message = JSON.parse(event.nativeEvent.data)
                if (message.action === 'dismiss') {
                    onDismiss(notification)
                } else if (message.action === 'custom') {
                    onAction?.('custom', message.context || {}, notification)
                }
            } catch {
                // Ignore malformed messages
            }
        },
        [notification, onDismiss, onAction]
    )

    // Fallback for Android: onNavigationStateChange can fire for postles://
    // navigations when onShouldStartLoadWithRequest hasn't blocked them yet.
    const handleNavigationStateChange = useCallback(
        (navState: { url: string }) => {
            const url = navState.url
            if (!url || url === 'about:blank') return
            if (isActionUrl(url)) handlePostlesUrl(url)
        },
        [handlePostlesUrl]
    )

    const handleShouldStartLoad = useCallback(
        (request: LoadRequest) => shouldStartInAppLoad(request, handlePostlesUrl),
        [handlePostlesUrl]
    )

    const handleLoad = useCallback(() => {
        onDisplay?.(notification)
    }, [notification, onDisplay])

    const handleError = useCallback(
        (syntheticEvent: { nativeEvent: { description: string; url?: string } }) => {
            const { description, url } = syntheticEvent.nativeEvent
            // Android last-resort fallback: if the WebView emits ERR_UNKNOWN_URL_SCHEME
            // for a postles:// URL before onShouldStartLoadWithRequest could block it,
            // handle it here instead of surfacing a load error.
            if (url && isActionUrl(url)) {
                handlePostlesUrl(url)
                return
            }
            onError?.(new Error(description))
        },
        [onError, handlePostlesUrl]
    )

    if (!WebView) {
        if (__DEV__) {
            console.warn(
                'Postles: react-native-webview is required for in-app messages. ' +
                'Install it with: npm install react-native-webview'
            )
        }
        return null
    }

    // Only HTML notifications can be displayed in the modal
    const content = notification.content as HtmlNotificationContent
    if (!content.html) return null

    return (
        <Modal
            visible={visible}
            transparent
            animationType="none"
            statusBarTranslucent
            onRequestClose={() => onDismiss(notification)}
        >
            <WebView
                source={{ html: content.html }}
                style={styles.webView}
                // react-native-webview opens non-matching origins with Linking itself, skipping our check.
                originWhitelist={['*']}
                setSupportMultipleWindows={false}
                javaScriptEnabled
                injectedJavaScript={
                    INJECTED_JS + (useDarkMode ? DARK_MODE_JS : LIGHT_MODE_JS)
                }
                onMessage={handleMessage}
                onNavigationStateChange={handleNavigationStateChange}
                onShouldStartLoadWithRequest={handleShouldStartLoad}
                onLoad={handleLoad}
                onError={handleError}
                scrollEnabled
                backgroundColor="transparent"
            />
        </Modal>
    )
}

const styles = StyleSheet.create({
    webView: {
        flex: 1,
        backgroundColor: 'transparent',
    },
})
