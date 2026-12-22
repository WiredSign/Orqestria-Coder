# Orqestria Remote — iOS App Store & Google Play Companion (`@orqestria/mobile`)

End-to-end encrypted (`X25519 + HKDF-SHA256 + AES-256-GCM`) companion app (`com.orqestria.remote`) built on Capacitor 8 + `@orqestria/remote-ui` + `@orqestria/remote-protocol`.

## Pre-configured Native Targets

- **Xcode (iOS):** `packages/mobile/ios/App/App.xcodeproj`
  - **Team ID:** `43X585QJL4` (*Wiredsign Zartkoruen Mukodo Reszvenytarsasag*)
  - **Bundle ID:** `com.orqestria.remote`
  - **Entitlements (`App/App.entitlements`):**
    - `com.apple.developer.associated-domains`: `applinks:orqestria.com`, `webcredentials:orqestria.com`
    - `aps-environment`: `production`
    - `keychain-access-groups`: `$(AppIdentifierPrefix)com.orqestria.remote`
  - **Privacy Manifest:** `App/PrivacyInfo.xcprivacy` (`NSPrivacyTracking = false`, `CA92.1`)
  - **Native Swift Bridges (`App/SceneDelegate.swift`):** `OrqestriaKeychainPlugin` (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`) + `OrqestriaBiometricsPlugin` (`LAContext` Face ID / Touch ID)
  - **App Store Review Guideline 3.1.1:** `allowBillingLinks === false` — zero external purchase, Stripe, or subscription links.

- **Android Studio (Google Play):** `packages/mobile/android/`
  - **Application ID:** `com.orqestria.remote`
  - **Deep Links (`AndroidManifest.xml`):** Verified App Links (`android:autoVerify="true"`) for `https://orqestria.com/account/remote` & `https://orqestria.com/mobile/callback`, plus `orqestria://auth/callback` OAuth 2.0 PKCE S256 callback.
  - **Push Notifications (FCM):** Place your Firebase `google-services.json` at `packages/mobile/android/app/google-services.json` (see `google-services.json.example`).

## Syncing Web Bundle & Submitting to Stores

```bash
# 1. Build @orqestria/remote-ui + @orqestria/mobile and copy into iOS & Android
npm run sync -w @orqestria/mobile

# 2. Open in Xcode (Archive -> Distribute App -> App Store Connect)
cd packages/mobile && npx cap open ios

# 3. Open in Android Studio (Build -> Generate Signed App Bundle / AAB)
cd packages/mobile && npx cap open android
```
