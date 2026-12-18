# Agent Note: Cursor dual-path login uses stored credentials and authorization

Status: implemented

English | [中文](2026-12-18-cursor-dual-path-login.zh.md)

## Problem

Cursor compositions previously required `CURSOR_API_KEY` before process start. The Web Models page had no Cursor card, and the official SDK login that mints a user API key had no DSH surface. Copying the DeepSeek account stack would add profile, balance, and notification machinery that Cursor SDK calls do not use. A generic authorization Web Remote would serve only Cursor in this change.

## Decision

Cursor authentication stays on the existing credential store and `ctx.authorization`. A pasted key is the `CURSOR_API_KEY` reference. SDK login writes grant `agent-loop-cursor/login` with `{ apiKey, email, expiresAt }` and does not dual-write that key into `CURSOR_API_KEY`. Resolution order is stored file key, then unexpired login grant, then launch environment and `.env`. `describe().source` distinguishes stored values from ambient ones so the environment cannot outrank login.

The Cursor Host plugin owns the `cursor` Remote (`status`, stream `login`, `cancelLogin`, `logout`) and calls `authorization.begin` / `cancel` internally, the same split DeepSeek account uses. The Cursor client plugin owns Models-card extras and first-run onboarding. DeepSeek onboarding and generic `providerUsable` stay unchanged. `cursor-base` mounts `cursor-auth` and disables `llm-pi-ai` until an OpenAI route is actually driven. Headless keeps credentials and authorization disabled, so login stays unavailable and resolution stays environment-only.

OpenAI API-key setup can reuse the Models page later. A Web login for pi-ai or ChatGPT waits until a second Web caller needs an authorization Remote.

## Alternatives considered

**Copy the DeepSeek account service.** Rejected because Cursor login produces an expiring API key, not an account token with profile and billing APIs.

**Add a generic authorization Remote now.** Rejected because this change has one Web caller. pi-ai already registers Host flows and has no Web login caller yet.

**Generalize DeepSeek onboarding to the default route.** Rejected because stock Web still uses DeepSeek onboarding, and `cursor-web` already completes that step with `adapter-absent`.

**Write the minted key into `CURSOR_API_KEY`.** Rejected because logout and clearing the pasted key would overwrite each other.

## Consequences

`cursor-web` can start without a key. The next run and model discovery pick up a saved key or login without restart. The Models green dot remains key-based because `describeRecord` has no expiry; Cursor card extras show login state. Signing out does not revoke the minted key at Cursor.

Verification: credential-resolution tests, stubbed SDK login-flow tests, `describeRecord` redaction tests, catalog configurable-provider registration, and Cursor client extras/onboarding tests.
