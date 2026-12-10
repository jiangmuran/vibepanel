//go:build ignore

// The other end of every connection scripts/fleet-check.sh makes: an AI
// provider for the key proxy to reach, and "the internet" for the egress
// tests. It says what it was sent, so the check can see which key arrived.
package main

import (
	"encoding/json"
	"flag"
	"log"
	"net/http"
	"strings"
)

func main() {
	addrs := flag.String("addr", "127.0.0.1:9999", "comma-separated listen addresses")
	flag.Parse()
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"path":    r.URL.Path,
			"apiKey":  r.Header.Get("X-Api-Key"),
			"auth":    r.Header.Get("Authorization"),
			"host":    r.Host,
			"usage":   map[string]int{"input_tokens": 7, "output_tokens": 3},
			"outside": "yes",
		})
	})
	list := strings.Split(*addrs, ",")
	for _, a := range list[1:] {
		go func(a string) { log.Fatal(http.ListenAndServe(a, h)) }(a)
	}
	log.Fatal(http.ListenAndServe(list[0], h))
}
