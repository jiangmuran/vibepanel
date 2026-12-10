// Package netguard answers one question for every part of the panel that
// connects somewhere on somebody else's say-so: is this address on the public
// internet?
//
// Two callers, and the reason it is a package rather than a function in one
// of them: a share page's sources (internal/httpapi/pagesources.go) and the
// fleet's egress proxy (internal/fleet/egress.go). Each refuses loopback,
// private and metadata addresses after resolution, and a list kept twice is a
// list where somebody adds 100.64.0.0/10 to one of them.
package netguard

import "net/netip"

var (
	cgnat   = netip.MustParsePrefix("100.64.0.0/10")
	thisNet = netip.MustParsePrefix("0.0.0.0/8")
	ietf    = netip.MustParsePrefix("192.0.0.0/24")
	// Benchmark is 198.18.0.0/15, which a fake-ip proxy hands out; the
	// share-page sources need it by name for that probe.
	Benchmark = netip.MustParsePrefix("198.18.0.0/15")
	reserved  = netip.MustParsePrefix("240.0.0.0/4")
	testNets  = []netip.Prefix{netip.MustParsePrefix("192.0.2.0/24"), netip.MustParsePrefix("198.51.100.0/24"), netip.MustParsePrefix("203.0.113.0/24"), netip.MustParsePrefix("2001:db8::/32")}
	nat64     = netip.MustParsePrefix("64:ff9b::/96")
	// RFC 8215, local-use NAT64: the translator is the operator's, and so is
	// the IPv4 it reaches, private ones included.
	nat64Local = netip.MustParsePrefix("64:ff9b:1::/48")
	sixToFour  = netip.MustParsePrefix("2002::/16")
	teredo     = netip.MustParsePrefix("2001::/32")
	orchid     = netip.MustParsePrefix("2001:10::/28")
)

// Public reports whether an address may be reached on somebody else's say-so:
// not loopback, private, link-local (which is where cloud metadata lives,
// 169.254.169.254 and fd00:ec2::254 both), CGNAT, multicast, unspecified,
// reserved, or an IPv6 form that carries an IPv4 address inside it.
func Public(a netip.Addr) bool {
	a = a.Unmap()
	if !a.IsValid() || a.IsLoopback() || a.IsPrivate() || a.IsLinkLocalUnicast() || a.IsLinkLocalMulticast() ||
		a.IsMulticast() || a.IsUnspecified() || a.IsInterfaceLocalMulticast() {
		return false
	}
	for _, p := range append([]netip.Prefix{cgnat, thisNet, ietf, Benchmark, reserved, nat64, nat64Local, sixToFour, teredo, orchid}, testNets...) {
		if p.Contains(a) {
			return false
		}
	}
	if a.Is4() && a == netip.MustParseAddr("255.255.255.255") {
		return false
	}
	return true
}
