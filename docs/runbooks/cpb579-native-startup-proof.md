# CPB579 native startup proof (B2 prerequisite)

The shared package manager's CPB579 native startup integration needs to distinguish a live response from its own newly launched Node process from a stale status receipt or another server on the same port. The public /api/livez contract remains unchanged.

The custom FTC server exposes GET /_vpos/internal/native-startup-proof only for an explicitly enabled managed launch:

- VPOS_MANAGED_BY_START_SH=1 and VPOS_CPB579_NATIVE_STARTUP=1
- actual socket peer is loopback (not a forwarded-header claim)
- current 64-character lifecycle token in x-vpos-lifecycle-token
- runtime is not suspending

The existing lifecycle token is rotated at startup in /tmp/fccapps/vposftc/.vpos-lifecycle-token. No second credential, persistent file, or elevated privilege is required. Never echo or log the token, place it in a URL, or pass it in a command line visible in process inventory.

Success is HTTP 200, no-store, JSON with ok=true, status=listening and pid equal to the actual Node process PID. Unauthorized, malformed, non-GET and disabled requests return 404; authenticated requests during suspension return 503. The token is never returned. This proves an authenticated live response, not database/JPL readiness or compliance. The future native launcher must compare the PID against its child, validate process start time, UID and control group, and recheck identity before recording acceptance.

No existing CPB539 launch sets the new opt-in flag, and no package in this commit starts using the endpoint. Do not enable it manually on the controller or use this change alone as authorization to accept a release.

Validation:
```sh
node --test tests/runtime/cpb579NativeStartupProof.test.mjs
npm run typecheck
npm run server:gen
npm test
```
The focused tests exercise the actual CommonJS helper and a real loopback HTTP fixture; the final assertion verifies source wiring in server.ts. Full bundled-server and controller verification are still required.
