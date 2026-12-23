package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"time"

	"arket/server/internal/deployment"
	"arket/server/internal/httpapi"
)

func defaultAddresses() (wallet, admin string) {
	if deployment.Mainnet {
		return "127.0.0.1:8194", "127.0.0.1:8192"
	}
	return "127.0.0.1:8195", "127.0.0.1:8193"
}

const labAddress = "127.0.0.1:8197"

// TLS terminates at the operator's proxy. Plain HTTP stays on this machine.
func validateListener(addr string) error {
	listener, err := netip.ParseAddrPort(addr)
	ip := listener.Addr()
	if err != nil || !ip.IsLoopback() || ip.Is4In6() || ip.Zone() != "" || listener.Port() == 0 || listener.String() != addr {
		return errors.New("use a loopback IP and decimal port, for example 127.0.0.1:8195")
	}
	return nil
}

func localOrigin(addr string) string {
	return "http://" + strings.TrimSuffix(addr, ":80")
}

func dashboardOrigin(addr, origin, walletAddr, walletOrigin string) (string, error) {
	if err := validateListener(addr); err != nil {
		return "", err
	}
	local := localOrigin(addr)
	if origin == "" {
		origin = local
	}
	if !httpapi.ValidBrowserOrigin(origin) || (origin != local && !strings.HasPrefix(origin, "https://")) {
		return "", errors.New("use the local dashboard URL or an exact lowercase HTTPS origin without the default port for -admin-origin")
	}
	if addr == walletAddr || slices.Contains(strings.Split(walletOrigin, ","), origin) {
		return "", errors.New("use separate wallet and administration addresses and origins")
	}
	return origin, nil
}

type endpoint struct {
	name    string
	addr    string
	handler http.Handler
}

// Bind all requested ports before accepting traffic. If a listener fails,
// stop its peers and let the coordinator shut down its background work.
func serveHTTP(ctx context.Context, endpoints ...endpoint) error {
	listeners := make([]net.Listener, len(endpoints))
	for i, e := range endpoints {
		listener, err := net.Listen("tcp", e.addr)
		if err != nil {
			return fmt.Errorf("%s listener: %w", e.name, err)
		}
		defer listener.Close()
		listeners[i] = listener
	}
	served := make(chan error, len(endpoints))
	servers := make([]*http.Server, len(endpoints))
	for i, e := range endpoints {
		srv := &http.Server{Handler: e.handler, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second}
		servers[i] = srv
		slog.Info("Arket "+e.name+" listening", "network", deployment.Network, "coordinator", deployment.Coordinator, "url", "http://"+listeners[i].Addr().String())
		go func() { served <- srv.Serve(listeners[i]) }()
	}
	var err error
	select {
	case <-ctx.Done():
	case err = <-served:
	}
	shutdown, done := context.WithTimeout(context.Background(), 5*time.Second)
	defer done()
	for _, srv := range servers {
		if srv.Shutdown(shutdown) != nil {
			_ = srv.Close()
		}
	}
	return err
}
