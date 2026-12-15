package deployment

// SignerSuccessor compares x-only keys in the release's verified order. A
// provider response alone cannot add a pin, reactivate one or reverse a step.
func SignerSuccessor(previous, next string) bool {
	for i, key := range retiredSigners {
		if previous != key[2:] {
			continue
		}
		if next == Signer[2:] {
			return true
		}
		for _, newer := range retiredSigners[:i] {
			if next == newer[2:] {
				return true
			}
		}
	}
	return false
}

func RetiredSigner(key string) bool {
	return SignerSuccessor(key, Signer[2:])
}

func RetiredSignerKeys() []string {
	keys := make([]string, len(retiredSigners))
	for i, pin := range retiredSigners {
		keys[i] = pin[2:]
	}
	return keys
}
