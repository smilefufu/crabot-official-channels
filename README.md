# Crabot Official Channels

Unified repository for Crabot's official channel plugins and the signed `@crabot/channel-registry` catalog.

## Packages

| Package | Version | Platform / Purpose | SDK Dependency |
| :--- | :--- | :--- | :--- |
| `packages/crabot-channel-feishu` | `0.1.4` | 飞书 / Lark (WebSocket) | `@crabot/channel-sdk@^0.1.0` |
| `packages/crabot-channel-slack` | `0.1.6` | Slack (Socket Mode + local CLI onboarding) | `@crabot/channel-sdk@^0.1.0` |
| `packages/crabot-channel-telegram` | `0.1.3` | Telegram (Bot API) | `@crabot/channel-sdk@^0.1.0` |
| `packages/crabot-channel-wechat` | `0.1.3` | WeChat (`wechat-connector`) | `@crabot/channel-sdk@^0.1.0` |
| `packages/crabot-channel-dingtalk` | `0.1.3` | 钉钉 (Stream Mode) | `@crabot/channel-sdk@^0.1.0` |
| `packages/crabot-channel-voice` | `0.1.3` | Paired foreground Voice terminal | `@crabot/channel-sdk@^0.1.0` |
| `packages/crabot-channel-matrix` | `0.1.2` | Matrix (SSO onboarding + `/sync`) | Standalone (zero SDK dep) |
| `registry/channel-registry.json` | `@crabot/channel-registry` | Ed25519-signed official channel catalog | — |

## Development

```bash
pnpm install
pnpm run build
pnpm run test
pnpm run pack:channels
pnpm run verify:registry
```

## Maintainer Release Workflow (Interactive npm 2FA)

GitHub Actions CI verifies builds, unit tests, tarball packing, registry signing, and cross-platform Slack CLI smoke tests without storing long-lived `NPM_TOKEN` or registry signing private keys.

To prepare and verify a release locally:

```bash
# 1. Build, test, pack, and validate dual-registry SDK availability for a single channel:
node scripts/release-channel.mjs <platform>

# 2. Or sign and verify @crabot/channel-registry:
node scripts/release-registry.mjs --version <ver> --private-key ~/.crabot-keys/key-2026-primary.private.pem

# 3. Publish using the printed single npm command (interactive 2FA), then sync & verify npmmirror:
node scripts/check-npmmirror.mjs <pkg>@<ver> --sync
```
