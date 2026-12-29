# FORGE Security Postmortem

**Review date:** 2026-10-19

**Repository:** FORGE (repository root)

**Scope:** Full-codebase security review of trust boundaries, authentication and authorization, MCP/API surfaces, secret handling, outbound networking, effect capabilities, filesystem/process access, and container configuration.

> The original findings below describe the pre-fix state. See
> [Remediation update](#remediation-update--2026-10-19) for repairs, verification,
> and remaining deployment limitations.

## Executive summary

The review found two verified high-severity vulnerabilities:

1. **Unauthenticated bearer-token disclosure through the web console** when the production Docker image binds the API to `0.0.0.0`.
2. **Private-network SSRF** because `allowLoopback: true` also permits RFC1918 private IPv4 destinations.

Either issue can become a control-plane compromise. The first directly exposes the API bearer token. The second can reach internal services from a Forge process that is authorized to make an HTTP request. The container also runs as root, which increases impact after control-plane compromise.

Critical release posture: **do not expose the current Docker deployment on an untrusted network until the first issue is fixed and remote access is placed behind an explicit authentication/TLS boundary.**

## Findings

| # | Severity | File | Lines | Vulnerability | Confidence |
|---|---|---|---:|---|---:|
| 1 | 🟠 HIGH | `Dockerfile`, `src/cli/cli.ts`, `src/api/server.ts` | 8-14; 716-719; 307-345 | Unauthenticated `GET /` can disclose the live bearer token when `FORGE_HOST=0.0.0.0` is reachable | 10/10 |
| 2 | 🟠 HIGH | `src/capabilities/safe-http.ts`, `src/capabilities/http.ts` | 66-72, 139-149; 30-38 | `allowLoopback: true` permits RFC1918 private addresses, enabling SSRF | 9/10 |

## Finding 1 — bearer-token disclosure from the web console

### Evidence

- `Dockerfile` sets `FORGE_HOST=0.0.0.0`.
- `src/cli/cli.ts` passes the configured host into `ForgeApi`.
- `src/api/server.ts` adds the configured host and port to the accepted Host allowlist.
- The root web-console response is served before authentication and embeds `this.token` in the HTML.

### Exploit path

1. Reach the published container port.
2. Send an unauthenticated `GET /` with an accepted Host header, such as `Host: 0.0.0.0:3000`.
3. Read the bearer token embedded in the returned HTML.
4. Reuse the token in the `Authorization` header against the authenticated API.

### Impact

The bearer token appears to authorize the control plane broadly. Depending on mission configuration, a successful attacker may be able to invoke provider, credential, filesystem, git, process, or other governed operations. The default root container user increases the impact of a subsequent compromise.

### Recommended remediation

- Never embed a bearer token in HTML that is reachable without authentication.
- Authenticate the console bootstrap request before returning any token-bearing content.
- Prefer a same-origin, short-lived, scoped session mechanism over exposing the API bearer token to browser markup.
- Bind to loopback by default. Require an explicit remote-deployment mode for non-loopback binding.
- Require TLS and an authenticated reverse proxy for remote deployments.
- Add an integration regression that starts with `FORGE_HOST=0.0.0.0` and asserts that unauthenticated `GET /` does not disclose any credential.
- Run the container as a dedicated non-root user.

## Finding 2 — private-network SSRF

### Evidence

- `src/capabilities/http.ts` invokes the safe HTTP implementation with `allowLoopback: true`.
- `src/capabilities/safe-http.ts` uses the same option while checking loopback and RFC1918 ranges.
- The implementation permits private IPv4 ranges when `allowLoopback` is true, despite the option name implying loopback-only behavior.

### Exploit path

1. Obtain or influence a hostname covered by an HTTP capability grant, or exploit DNS rebinding against an approved hostname.
2. Resolve the hostname to a private address such as `10.0.0.1`, `172.16.0.1`, or `192.168.0.1`.
3. Trigger the governed HTTP request.
4. Forge accepts the resolved destination and connects to the internal service.

Redirect host validation and socket pinning do not prevent this when the approved hostname itself resolves to a private destination.

### Impact

An attacker may use Forge as a network pivot into internal admin APIs, databases, service meshes, cloud control planes, or other private services reachable from the process namespace.

### Recommended remediation

- Separate loopback authorization from private-network authorization.
- Always block RFC1918, link-local, CGNAT, IPv6 ULA, multicast, and reserved destinations unless an explicit CIDR grant authorizes them.
- If private destinations are a legitimate product requirement, model them as explicit, reviewed network grants rather than a Boolean option.
- Revalidate every DNS result and redirect destination.
- Add regression tests for `10/8`, `172.16/12`, and `192.168/16` with `allowLoopback: true`.
- Add DNS-rebinding and redirect tests.
- Add deployment-level egress restrictions and cloud metadata endpoint protections.

## Residual risks

These were not confirmed as separate exploitable findings in this review, but they materially increase impact:

- A single bearer token appears to provide broad authenticated control-plane access.
- Configurable provider `baseUrl` values may allow model traffic to be redirected after API compromise, potentially forwarding provider credentials.
- The Docker image runs as root.
- Host-mounted `.forge`, session, environment, journal, and artifact permissions were not verified.
- Runtime firewall, egress policy, reverse-proxy, and TLS configuration are deployment-dependent and were not available for verification.
- Provider-specific credential forwarding was not exhaustively tested for every adapter.

## Verification gaps

- Remote exposure of the Docker port was not established on the current host.
- Whether every HTTP hostname is always approved by a human grant was not proven across all mission paths.
- Linux/Docker runtime validation was unavailable because the current environment lacks a running Docker daemon.
- Browser/UI security behavior was not exercised with full browser QA.

## Remediation priority

1. **Block remote exposure immediately** or place the service behind an authenticated TLS reverse proxy.
2. Fix root-console authentication and remove token embedding from unauthenticated HTML.
3. Fix private-network destination validation and add DNS-rebinding regressions.
4. Drop container privileges and define a least-privilege runtime user.
5. Add deployment acceptance tests for host binding, credential disclosure, network egress, and metadata-service access.

## Remediation update — 2026-10-19

The findings above are retained as the historical diagnosis. Both verified
vulnerabilities have now been corrected in source and regression-tested locally.
This is not a claim that all residual deployment risks are resolved.

### Finding 1: fixed; Docker runtime verification pending

- `src/api/server.ts` serves token-free console HTML, including on an explicitly
  configured wildcard listener. Protected APIs still require the bearer.
- `src/api/webui.ts` requires manual operator token entry before initialization.
  The token remains in page memory, is not embedded into HTML or browser
  storage/cookies, and must be entered again after reload.
- Non-loopback binding requires explicit exact `allowedOrigins`, exposed by the
  CLI as `FORGE_ALLOWED_ORIGINS`. A bind address no longer enters the Host
  allowlist automatically; foreign/null Origins and forged Hosts are rejected.
  This allowlist is not authentication or TLS.
- `Dockerfile` defaults to loopback and uses dedicated non-root UID/GID `10001`,
  with a writable `.forge` directory. `README.md` documents explicit container
  network opt-in, loopback-only port publishing, volume ownership, and a trusted
  TLS reverse proxy or SSH tunnel for remote access.
- `test/security/console-boundary.test.ts` reproduces the original disclosure
  boundary on a real `0.0.0.0` listener, checks no credential is returned, checks
  missing/invalid remote opt-in, and preserves authenticated API access.
- `scripts/e2e-ci.mts` verifies invalid-token rejection, manual connection, no
  protected requests before connection, no bearer persistence/HTML disclosure,
  normal console interactions, and reauthentication after reload.

### Finding 2: fixed

- `src/capabilities/safe-http.ts` now permits only actual loopback under
  `allowLoopback`. RFC1918, metadata/link-local, CGNAT, multicast, unspecified,
  documentation and reserved destinations remain blocked regardless of that flag.
- IPv6 checks normalize compressed/expanded/mapped forms and conservatively
  reject special translation/tunnel destinations. Eligible public IPv6 is
  restricted to global unicast `2000::/3`, excluding special-purpose ranges.
- Every DNS answer and redirect hop remains validated, and connections remain
  pinned to the validated IP. No private-network CIDR grant mechanism was added.
- `test/capabilities/safe-http-ssrf.test.ts` covers literals, mixed DNS answers in
  both orders, mapped IPv6, redirects, DNS pinning and permitted loopback.
  Network fixtures are local; private/external destinations are never contacted.

### Verification on the combined working tree

Environment: Windows, Node `v26.11.1`. The full suite includes pre-existing
uncommitted MCP hardening; those files were not changed by this remediation.

| Command | Result |
|---|---|
| `npm test` | PASS — 506 tests, 0 failures, 0 skipped |
| `npm run test:e2e` | PASS — 17/17 browser checks |
| `npm run typecheck` | PASS |
| `npm run lint` | PASS |
| `npm run build` | PASS |
| `git diff --check` | PASS; only Git line-ending conversion notices |

Both implementation parts were preceded by failing regression tests. The console
and SSRF tests passed after the fixes; the combined gates above were then rerun
independently in the parent session. Browser evidence from that run is in
`e2e-artifacts/2026-10-19T06-25-35-207Z/` (ignored local test output).

### Remaining limits and operator actions

- Docker daemon access remains unavailable; image build/start, effective UID,
  named-volume ownership and real container port exposure must be checked on a
  Linux/Docker host before deployment. The pinned Node 24 runtime was not tested
  in this session.
- `npm run typecheck:tests` remains the pre-existing failing test-type lane;
  agents reran it and reported errors outside the new security test files. It is
  not included in the passing source typecheck claim.
- A single operator bearer still grants broad control-plane access. SSE still
  uses bearer query authentication restricted to `/events`; avoid logging those
  URLs. Short-lived/scoped browser sessions are not implemented by this patch.
- TLS/reverse-proxy authentication and deployment egress/firewall policies remain
  operator responsibilities; the patch does not provision or verify them.
- Provider-specific credential forwarding and existing host-mounted state
  permissions remain outside the verified closure of these two findings.
