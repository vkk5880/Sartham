package gateway

import "runtime"

func numCPU() int { return runtime.NumCPU() }
