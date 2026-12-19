package main

import (
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	neturl "net/url"
	"path"
	"strconv"
	"strings"
)

// Validate both sides before opening the database. The coordinator can use
// loopback WS behind a proxy, but the pinned HTTPS wallet must receive WSS.
func browserRelays(assets http.Handler, raw, origin, primary, backup string) (http.Handler, []string, error) {
	if raw == "" && primary == "" && backup == "" {
		return assets, nil, nil
	}
	routes := strings.Split(raw, ",")
	if err := validateServiceRelays(routes, ""); err != nil {
		return nil, nil, err
	}
	secure := strings.HasPrefix(origin, "https://")
	if backup != "" && (primary == "" || !secure || len(routes) != 2) {
		return nil, nil, errors.New("-backup-relay-proxy requires -relay-proxy, an HTTPS origin and two distinct relays")
	}
	if primary != "" {
		target, err := localRelayProxy(primary, routes[0])
		if err != nil {
			return nil, nil, errors.New("-relay-proxy must name the first loopback service relay")
		}
		mux := http.NewServeMux()
		mux.Handle("/relay", http.StripPrefix("/relay", httputil.NewSingleHostReverseProxy(target)))
		routes[0] = "/relay"
		if backup != "" {
			target, err := localRelayProxy(backup, routes[1])
			if err != nil {
				return nil, nil, errors.New("-backup-relay-proxy must name the second loopback service relay")
			}
			mux.Handle("/recovery-relay", http.StripPrefix("/recovery-relay", httputil.NewSingleHostReverseProxy(target)))
			routes[1] = "wss://" + strings.TrimPrefix(origin, "https://") + "/recovery-relay"
		}
		mux.Handle("/", assets)
		assets = mux
	}
	if secure {
		wallet := "wss://" + strings.TrimPrefix(origin, "https://")
		published := append([]string(nil), routes...)
		if published[0] == "/relay" {
			published[0] = wallet + "/relay"
		}
		if err := validateServiceRelays(published, wallet); err != nil {
			return nil, nil, err
		}
	}
	return assets, routes, nil
}

func localRelayProxy(proxy, route string) (*neturl.URL, error) {
	u, err := neturl.Parse(proxy)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.User != nil ||
		u.Port() == "" || proxy != "http://"+u.Host || route != "ws://"+u.Host {
		return nil, errors.New("relay proxy must match its loopback service route")
	}
	return u, nil
}

func validateServiceRelays(routes []string, wallet string) error {
	if len(routes) < 1 || len(routes) > 3 {
		return errors.New("configure one to three distinct service relay routes")
	}
	seen := map[string]bool{}
	for _, route := range routes {
		u, err := neturl.Parse(route)
		if err != nil || u.Hostname() == "" || u.User != nil || strings.HasSuffix(u.Host, ":") ||
			strings.ContainsAny(route, "?# \\") || !strings.HasPrefix(route, u.Scheme+"://") {
			return errors.New("invalid relay URL")
		}
		host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
		ip := net.ParseIP(host)
		local := host == "localhost" || ip != nil && ip.IsLoopback()
		if u.Scheme != "wss" && !(u.Scheme == "ws" && local) {
			return errors.New("relay requires WSS or loopback WS")
		}
		if wallet != "" {
			if u.Scheme != "wss" {
				return errors.New("HTTPS wallets require WSS or a relay proxy for each loopback WS route")
			}
			if (local || strings.HasSuffix(host, ".localhost")) && route != wallet+"/relay" && route != wallet+"/recovery-relay" {
				return errors.New("use a public WSS address or a relay proxy for a loopback service relay")
			}
		}
		port := u.Port()
		if port == "" {
			if u.Scheme == "ws" {
				port = "80"
			} else {
				port = "443"
			}
		}
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return errors.New("invalid relay port")
		}
		if local {
			host = "localhost"
		}
		id := u.Scheme + "://" + net.JoinHostPort(host, strconv.Itoa(n)) + path.Clean("/"+u.EscapedPath())
		if seen[id] {
			return errors.New("duplicate relay URL")
		}
		seen[id] = true
	}
	return nil
}
