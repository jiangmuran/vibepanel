module github.com/jiangmuran/vibepanel

go 1.26.0

// go1.26.12 fixes the net/http and mime/multipart vulnerabilities reachable
// from this code that govulncheck named after go1.26.11 (GO-2026-7037, -7039,
// -7049, -7051, -7052, the x/net halves of which x/net v0.64.0 fixes).
// go1.26.11 fixed two before them (GO-2026-6859, an HTTP/1 server crash via the MaxBytesReader header
// race, and GO-2026-6809, distrusting compromised x509 intermediates), on top
// of the ten go1.26.9 was pinned for (GO-2026-6617, -6613, -6612, -6611,
// -6610, -6609, -6608, -6607, -6605, -6603) and the five go1.26.6 was first
// pinned for (GO-2026-6089, -6090, -6218, -5972, -5026); pinned so release
// binaries are built with the fixed stdlib, not whichever the runner happens
// to have. govulncheck is how each of these was found; it runs in CI (see
// .github/workflows/check.yml) precisely because the pins drift otherwise.
toolchain go1.26.12

require (
	github.com/BurntSushi/toml v1.6.0
	github.com/caddyserver/certmagic v0.25.4
	github.com/coder/websocket v1.8.15
	github.com/creack/pty v1.1.24
	github.com/dop251/goja v0.0.0-20260911104922-fabc3b8078ad
	github.com/go-chi/chi/v5 v5.3.2
	github.com/go-webauthn/webauthn v0.17.4
	github.com/hanwen/go-fuse/v2 v2.12.1
	github.com/libdns/cloudflare v0.2.2
	golang.org/x/crypto v0.60.0
	golang.org/x/sys v0.50.0
	modernc.org/sqlite v1.57.0
)

require (
	github.com/caddyserver/zerossl v0.1.5 // indirect
	github.com/dlclark/regexp2/v2 v2.5.2 // indirect
	github.com/dustin/go-humanize v1.0.1 // indirect
	github.com/fxamacker/cbor/v2 v2.9.2 // indirect
	github.com/go-sourcemap/sourcemap v2.1.3+incompatible // indirect
	github.com/go-viper/mapstructure/v2 v2.5.0 // indirect
	github.com/go-webauthn/x v0.2.6 // indirect
	github.com/golang-jwt/jwt/v5 v5.3.1 // indirect
	github.com/google/go-tpm v0.9.8 // indirect
	github.com/google/pprof v0.0.0-20260802141513-ef3492d7dac3 // indirect
	github.com/google/uuid v1.6.0 // indirect
	github.com/klauspost/cpuid/v2 v2.3.0 // indirect
	github.com/libdns/libdns v1.1.1 // indirect
	github.com/mattn/go-isatty v0.0.24 // indirect
	github.com/mholt/acmez/v3 v3.1.6 // indirect
	github.com/miekg/dns v1.1.72 // indirect
	github.com/ncruces/go-strftime v1.0.0 // indirect
	github.com/philhofer/fwd v1.2.0 // indirect
	github.com/remyoudompheng/bigfft v0.0.0-20230129092748-24d4a6f8daec // indirect
	github.com/tinylib/msgp v1.6.4 // indirect
	github.com/x448/float16 v0.8.4 // indirect
	github.com/zeebo/blake3 v0.2.4 // indirect
	go.uber.org/multierr v1.11.0 // indirect
	go.uber.org/zap v1.27.1 // indirect
	go.uber.org/zap/exp v0.3.0 // indirect
	golang.org/x/mod v0.42.0 // indirect
	golang.org/x/net v0.64.0 // indirect
	golang.org/x/sync v0.25.0 // indirect
	golang.org/x/text v0.44.0 // indirect
	golang.org/x/tools v0.52.0 // indirect
	modernc.org/libc v1.74.4 // indirect
	modernc.org/mathutil v1.7.1 // indirect
	modernc.org/memory v1.11.0 // indirect
)
