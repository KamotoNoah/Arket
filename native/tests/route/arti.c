#include <stdint.h>
// Compiled by Xcode in the disposable simulator checkout only.
#if defined(__APPLE__)
#include <TargetConditionals.h>
#if !TARGET_OS_SIMULATOR
#error "The route fixture must never be linked into a device build"
#endif
#include "arti_mobile.h"
#endif

int32_t arti_mobile_initialize(const char *path) { return 0; }
uint8_t arti_mobile_bootstrap_progress(void) { return 100; }
int32_t arti_mobile_start_socks_proxy(uint16_t port) { return 19651; }
int32_t arti_mobile_destroy(void) { return 0; }
