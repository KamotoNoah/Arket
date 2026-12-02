#include <stdint.h>
// Simulator-only substitute for the embedded Arti library.
int32_t arti_mobile_initialize(const char *path) { return 0; }
uint8_t arti_mobile_bootstrap_progress(void) { return 100; }
int32_t arti_mobile_start_socks_proxy(uint16_t port) { return 19651; }
int32_t arti_mobile_destroy(void) { return 0; }
