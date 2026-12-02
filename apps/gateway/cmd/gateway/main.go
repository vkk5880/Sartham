// Command gateway is the permanent edge gateway entrypoint. It loads the
// configuration, builds the importable pipeline in internal/gateway and runs it
// until SIGINT or SIGTERM.
package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/sartham/gateway/internal/config"
	"github.com/sartham/gateway/internal/gateway"
)

func main() { os.Exit(run()) }

func run() int {
	cfg, err := config.LoadConfigFromEnv()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	app, err := gateway.NewApp(cfg)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := app.Run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, "gateway: stopped with an error")
		return 1
	}
	return 0
}
