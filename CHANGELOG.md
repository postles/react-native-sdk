# Changelog

## 0.6.0

- `handleDeepLink` opens only `https` destinations, plus any schemes you list in the new `allowedSchemes` config option. The redirect is decoded once.
- In-app messages block every navigation except a tap on an `https` link in the top frame, which opens the browser. `parcelvoy://` action links behave like `postles://`.
- `reset()`, and `identify()` with a different user ID, clear the in-app messages `useInAppMessages` has waiting or on screen.
- Anonymous and device IDs use `crypto.getRandomValues` when the runtime provides it.
- `react-native-webview` (13 or later) and `react-native-device-info` (10 or later) are declared as optional peer dependencies.
