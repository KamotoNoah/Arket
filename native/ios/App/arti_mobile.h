#ifndef ROBOSATS_ARTI_MOBILE_H
#define ROBOSATS_ARTI_MOBILE_H

#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

char *arti_mobile_version(void);
void arti_mobile_string_free(char *value);
int32_t arti_mobile_initialize(const char *data_directory);
uint8_t arti_mobile_bootstrap_progress(void);
char *arti_mobile_bootstrap_status(void);
int32_t arti_mobile_start_socks_proxy(uint16_t requested_port);
int32_t arti_mobile_stop_socks_proxy(void);
int32_t arti_mobile_destroy(void);
char *arti_mobile_last_error(void);

typedef struct ArtiOnionSession ArtiOnionSession;
typedef void (*ArtiOnionReply)(uintptr_t context, const uint8_t *bytes, size_t len, bool success);
ArtiOnionSession *arti_mobile_onion_new(uint16_t port, const uint8_t *descriptor, size_t len);
void arti_mobile_onion_free(ArtiOnionSession *session);
void arti_mobile_onion_invoke(const ArtiOnionSession *session, const uint8_t *request, size_t len,
                              uintptr_t context, ArtiOnionReply reply);

#ifdef __cplusplus
}
#endif

#endif
