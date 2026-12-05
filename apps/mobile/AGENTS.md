# @nemu/mobile

Expo SDK 58 app. Expo renames and removes APIs every SDK, so check an Expo, EAS or React Native API against https://docs.expo.dev/versions/v58.0.0/ (index: https://docs.expo.dev/llms.txt) before you use it, not memory.

- Add or remove Expo modules with `pnpm expo:install <pkg>` / `pnpm expo:uninstall <pkg>` from the repo root, so versions match the SDK.
- A library with native code needs a development build (`pnpm dev:ios`, `pnpm dev:android` or `eas build --profile development`); Expo Go won't load it.
- Prefer an Expo module over a third-party library.
