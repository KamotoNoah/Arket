package httpapi

import (
	"arket/server/internal/deployment"
	"arket/server/internal/onion"
	"net/netip"
	"net/url"
	"slices"
	"strings"
)

// A wallet can have one HTTPS site and one HTTP onion. The empty set is
// reserved for local development behind a proxy that preserves Host.
type walletOrigins struct {
	site, tor *url.URL
}

func parseWalletOrigins(raw string) walletOrigins {
	var origins walletOrigins
	entries := strings.SplitN(raw, ",", 3)
	if len(entries) > 2 {
		return walletOrigins{}
	}
	for i, entry := range entries {
		u := parseBrowserOrigin(entry)
		if u == nil {
			return walletOrigins{}
		}
		host := u.Hostname()
		if strings.HasSuffix(strings.TrimRight(host, "."), ".onion") {
			// Tor authenticates the public key encoded in a v3 onion address.
			// Plain HTTP to a DNS name provides no such host authentication.
			if i != len(entries)-1 || u.Scheme != "http" || !onion.ValidHost(host) {
				return walletOrigins{}
			}
			origins.tor = u
		} else {
			ip, _ := netip.ParseAddr(host)
			local := len(entries) == 1 && (host == "localhost" || ip.IsLoopback())
			if i != 0 || (u.Scheme != "https" && !local) {
				return walletOrigins{}
			}
			origins.site = u
		}
	}
	return origins
}

func ValidWalletOrigins(raw string) bool {
	return parseWalletOrigins(raw) != (walletOrigins{})
}

// Match Host before checking Origin. A request to one front door must
// never borrow the other front door's Origin or WebSocket permissions.
func (origins walletOrigins) match(host string, requireHost bool) *url.URL {
	if tor := origins.tor; tor != nil && strings.EqualFold(withoutDefaultPort(host, tor.Scheme), tor.Host) {
		return tor
	}
	// Preserve support for a rewritten Host on single-site development proxies.
	if site := origins.site; site != nil && (!requireHost && origins.tor == nil ||
		strings.EqualFold(withoutDefaultPort(host, site.Scheme), site.Host)) {
		return site
	}
	return nil
}

func browserPolicy(tor *url.URL, twins []string) string {
	const start = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self' wss: "
	const end = "; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"
	services := "https://arkade-os.github.io https://mutinynet.arkade.sh https://executor.mutinynet.arkade.sh https://lnurl.mutinynet.arkade.sh https://mempool.mutinynet.arkade.sh https://mutinynetswap.lendasat.com"
	if deployment.Mainnet {
		services = "https://arkade-os.github.io/solver-registry/ https://lnurl.arkade.sh https://arkade.money https://arkade.computer https://mempool.arkade.sh https://executor.arkade.sh"
	}
	if tor != nil {
		// 'self' does not cover WebSockets in every browser. Only the matched
		// onion page and its workers get explicit plain WS origins.
		sources := []string{"ws://" + tor.Host}
		for _, raw := range twins {
			u, err := url.Parse(raw)
			if err == nil && u.Scheme == "ws" && validAuthority(u) && !strings.HasPrefix(u.Host, "[") && onion.ValidHost(u.Hostname()) {
				if source := "ws://" + u.Host; !slices.Contains(sources, source) {
					sources = append(sources, source)
				}
			}
		}
		services += " " + strings.Join(sources, " ")
	} else if !deployment.Mainnet {
		services += " ws://127.0.0.1:* ws://localhost:*"
	}
	return start + services + end
}
