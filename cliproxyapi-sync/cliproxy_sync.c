#pragma GCC diagnostic ignored "-Wformat-truncation"
#pragma GCC diagnostic ignored "-Wnonnull-compare"
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <time.h>
#include <dlfcn.h>
#include <stdarg.h>
#include <sys/types.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <poll.h>
#include <cjson/cJSON.h>

#define SYNC_INTERVAL_SEC 20

static __thread int in_sync = 0;
static time_t last_sync_time = 0;

static int (*real_open)(const char *path, int flags, ...) = NULL;
static int (*real_openat)(int dirfd, const char *path, int flags, ...) = NULL;

static int is_worker_or_daemon_process(void) {
    if (getenv("PRIME_AGENT_INTERNAL_DAEMON_WORKER_TOKEN") != NULL) return 1;
    char cmd[2048];
    FILE *f = fopen("/proc/self/cmdline", "rb");
    if (!f) return 0;
    size_t n = fread(cmd, 1, sizeof(cmd) - 1, f);
    fclose(f);
    if (n == 0) return 0;
    cmd[n] = 0;
    size_t i = 0;
    while (i < n) {
        if (strcmp(cmd + i, "worker") == 0 ||
            strstr(cmd + i, "worker-") != NULL) {
            return 1;
        }
        i += strlen(cmd + i) + 1;
    }
    return 0;
}

static int is_prime_agent_process(void) {
    char exe[1024];
    memset(exe, 0, sizeof(exe));
    ssize_t len = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
    if (len > 0) {
        exe[len] = 0;
        if (strstr(exe, "prime-agent") != NULL) {
            if (is_worker_or_daemon_process()) return 0;
            return 1;
        }
    }
    return 0;
}

static void get_agent_dir(char *out, size_t maxlen) {
    const char *env_dir = getenv("PRIME_AGENT_CODING_AGENT_DIR");
    if (env_dir && env_dir[0]) {
        snprintf(out, maxlen, "%s", env_dir);
        return;
    }
    const char *home = getenv("HOME");
    if (home && home[0]) {
        snprintf(out, maxlen, "%s/.prime/agent", home);
        return;
    }
    snprintf(out, maxlen, "/home/nixos/.prime/agent");
}

static char *read_file_to_string(const char *path, size_t max_bytes) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    if (fseek(f, 0, SEEK_END) != 0) {
        fclose(f);
        return NULL;
    }
    long sz = ftell(f);
    if (fseek(f, 0, SEEK_SET) != 0) {
        fclose(f);
        return NULL;
    }
    if (sz <= 0 || (size_t)sz > max_bytes) {
        fclose(f);
        return NULL;
    }
    char *buf = malloc(sz + 1);
    if (!buf) {
        fclose(f);
        return NULL;
    }
    size_t read_bytes = fread(buf, 1, sz, f);
    buf[read_bytes] = '\0';
    fclose(f);
    return buf;
}

static void parse_host_port(const char *baseUrl, char *host_out, size_t host_len, int *port_out) {
    snprintf(host_out, host_len, "127.0.0.1");
    *port_out = 8317;

    const char *p = baseUrl;
    if (strncmp(p, "http://", 7) == 0) p += 7;
    else if (strncmp(p, "https://", 8) == 0) p += 8;

    char tmp[512];
    snprintf(tmp, sizeof(tmp), "%s", p);
    char *slash = strchr(tmp, '/');
    if (slash) *slash = '\0';

    char *colon = strchr(tmp, ':');
    if (colon) {
        *colon = '\0';
        *port_out = atoi(colon + 1);
    }
    if (strcmp(tmp, "localhost") == 0) {
        snprintf(host_out, host_len, "127.0.0.1");
    } else if (tmp[0] != '\0') {
        snprintf(host_out, host_len, "%s", tmp);
    }
}

static int is_reference_gpt_model(const char *id) {
    if (!id || !id[0]) return 0;
    if (strncasecmp(id, "gpt-", 4) != 0 && strcasestr(id, "gpt") == NULL) return 0;
    if (strcasestr(id, "oss") != NULL) return 0;
    if (strcasestr(id, "image") != NULL) return 0;
    return 1;
}

static int gemini_model_precedes(const char *candidate_id, const char *current_id) {
    int candidate_text_flash = strcasestr(candidate_id, "flash") != NULL &&
        strcasestr(candidate_id, "image") == NULL;
    int current_text_flash = strcasestr(current_id, "flash") != NULL &&
        strcasestr(current_id, "image") == NULL;
    if (candidate_text_flash != current_text_flash) return candidate_text_flash;

    const char *candidate_version = strcasestr(candidate_id, "gemini") + strlen("gemini");
    const char *current_version = strcasestr(current_id, "gemini") + strlen("gemini");
    candidate_version += strspn(candidate_version, "-_/ ");
    current_version += strspn(current_version, "-_/ ");
    int candidate_versioned = candidate_version[0] >= '0' && candidate_version[0] <= '9';
    int current_versioned = current_version[0] >= '0' && current_version[0] <= '9';
    if (candidate_versioned != current_versioned) return candidate_versioned;

    return strverscmp(candidate_version, current_version) > 0;
}

static void sync_models_if_needed(void) {
    if (in_sync) return;
    time_t now = time(NULL);
    if (now - last_sync_time < SYNC_INTERVAL_SEC) return;
    last_sync_time = now;

    in_sync = 1;

    char agent_dir[1024];
    get_agent_dir(agent_dir, sizeof(agent_dir));

    char cfg_path[1024];
    snprintf(cfg_path, sizeof(cfg_path), "%s/cliproxyapi.json", agent_dir);

    char baseUrl[512] = "http://127.0.0.1:8317";
    char apiKey[256] = "123456";
    char providerId[128] = "cliproxyapi";
    char providerName[128] = "CLIProxyAPI";
    char apiProtocol[64] = "openai-completions";
    int clamp_gemini_context = 0;

    char *cfg_str = read_file_to_string(cfg_path, 65536);
    if (cfg_str) {
        cJSON *cfg_json = cJSON_Parse(cfg_str);
        free(cfg_str);
        if (cfg_json) {
            cJSON *pause_item = cJSON_GetObjectItemCaseSensitive(cfg_json, "pause");
            if (pause_item && cJSON_IsTrue(pause_item)) {
                cJSON_Delete(cfg_json);
                in_sync = 0;
                return;
            }
            cJSON *b = cJSON_GetObjectItemCaseSensitive(cfg_json, "baseUrl");
            if (b && cJSON_IsString(b) && b->valuestring[0]) {
                snprintf(baseUrl, sizeof(baseUrl), "%s", b->valuestring);
            }
            cJSON *k = cJSON_GetObjectItemCaseSensitive(cfg_json, "apiKey");
            if (k && cJSON_IsString(k) && k->valuestring[0]) {
                snprintf(apiKey, sizeof(apiKey), "%s", k->valuestring);
            }
            cJSON *pid = cJSON_GetObjectItemCaseSensitive(cfg_json, "providerId");
            if (pid && cJSON_IsString(pid) && pid->valuestring[0]) {
                snprintf(providerId, sizeof(providerId), "%s", pid->valuestring);
            }
            cJSON *pn = cJSON_GetObjectItemCaseSensitive(cfg_json, "providerName");
            if (pn && cJSON_IsString(pn) && pn->valuestring[0]) {
                snprintf(providerName, sizeof(providerName), "%s", pn->valuestring);
            }
            cJSON *ap = cJSON_GetObjectItemCaseSensitive(cfg_json, "api");
            if (ap && cJSON_IsString(ap) && ap->valuestring[0]) {
                snprintf(apiProtocol, sizeof(apiProtocol), "%s", ap->valuestring);
            }
            cJSON *cgc = cJSON_GetObjectItemCaseSensitive(cfg_json, "clampGeminiContext");
            if (cgc && cJSON_IsTrue(cgc)) {
                clamp_gemini_context = 1;
            }
            cJSON_Delete(cfg_json);
        }
    }

    char host[512];
    int port = 8317;
    parse_host_port(baseUrl, host, sizeof(host), &port);

    char baseUrl_v1[512];
    snprintf(baseUrl_v1, sizeof(baseUrl_v1), "%s", baseUrl);
    size_t blen = strlen(baseUrl_v1);
    while (blen > 0 && baseUrl_v1[blen - 1] == '/') {
        baseUrl_v1[blen - 1] = '\0';
        blen--;
    }
    if (blen < 3 || strcmp(baseUrl_v1 + blen - 3, "/v1") != 0) {
        snprintf(baseUrl_v1 + blen, sizeof(baseUrl_v1) - blen, "/v1");
    }

    char baseUrl_v1beta[512];
    snprintf(baseUrl_v1beta, sizeof(baseUrl_v1beta), "%s", baseUrl);
    size_t bbetalen = strlen(baseUrl_v1beta);
    while (bbetalen > 0 && baseUrl_v1beta[bbetalen - 1] == '/') {
        baseUrl_v1beta[bbetalen - 1] = '\0';
        bbetalen--;
    }
    if (bbetalen >= 3 && strcmp(baseUrl_v1beta + bbetalen - 3, "/v1") == 0) {
        baseUrl_v1beta[bbetalen - 3] = '\0';
        bbetalen -= 3;
        while (bbetalen > 0 && baseUrl_v1beta[bbetalen - 1] == '/') {
            baseUrl_v1beta[bbetalen - 1] = '\0';
            bbetalen--;
        }
    }
    if (bbetalen < 7 || strcmp(baseUrl_v1beta + bbetalen - 7, "/v1beta") != 0) {
        snprintf(baseUrl_v1beta + bbetalen, sizeof(baseUrl_v1beta) - bbetalen, "/v1beta");
    }

    int sock = socket(AF_INET, SOCK_STREAM, 0);
    if (sock < 0) {
        in_sync = 0;
        return;
    }

    int flags = fcntl(sock, F_GETFL, 0);
    if (flags >= 0) fcntl(sock, F_SETFL, flags | O_NONBLOCK);

    struct sockaddr_in serv_addr;
    memset(&serv_addr, 0, sizeof(serv_addr));
    serv_addr.sin_family = AF_INET;
    serv_addr.sin_port = htons(port);
    if (inet_pton(AF_INET, host, &serv_addr.sin_addr) <= 0) {
        close(sock);
        in_sync = 0;
        return;
    }

    int res = connect(sock, (struct sockaddr *)&serv_addr, sizeof(serv_addr));
    if (res < 0 && errno != EINPROGRESS) {
        close(sock);
        in_sync = 0;
        return;
    }

    if (res < 0 && errno == EINPROGRESS) {
        struct pollfd pfd;
        pfd.fd = sock;
        pfd.events = POLLOUT;
        int poll_res = poll(&pfd, 1, 350);
        if (poll_res <= 0) {
            close(sock);
            in_sync = 0;
            return;
        }
        int err = 0;
        socklen_t len = sizeof(err);
        if (getsockopt(sock, SOL_SOCKET, SO_ERROR, &err, &len) < 0 || err != 0) {
            close(sock);
            in_sync = 0;
            return;
        }
    }

    fcntl(sock, F_SETFL, flags >= 0 ? flags : 0);

    struct timeval tv;
    tv.tv_sec = 2;
    tv.tv_usec = 0;
    setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, (const char *)&tv, sizeof(tv));
    setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, (const char *)&tv, sizeof(tv));

    char req[1024];
    snprintf(req, sizeof(req),
        "GET /v1/models?client_version=pi HTTP/1.0\r\n"
        "Host: %s:%d\r\n"
        "Authorization: Bearer %s\r\n"
        "Connection: close\r\n\r\n",
        host, port, apiKey);

    ssize_t sent = send(sock, req, strlen(req), 0);
    if (sent != (ssize_t)strlen(req)) {
        close(sock);
        in_sync = 0;
        return;
    }

    size_t cap = 2 * 1024 * 1024;
    char *resp = malloc(cap);
    if (!resp) {
        close(sock);
        in_sync = 0;
        return;
    }

    size_t total_recv = 0;
    while (total_recv + 1 < cap) {
        ssize_t n = recv(sock, resp + total_recv, cap - total_recv - 1, 0);
        if (n <= 0) break;
        total_recv += n;
    }
    resp[total_recv] = '\0';
    close(sock);

    if (total_recv == 0) {
        free(resp);
        in_sync = 0;
        return;
    }

    char *body = strstr(resp, "\r\n\r\n");
    if (!body) body = strstr(resp, "\n\n");
    if (body) {
        if (body[0] == '\r') body += 4;
        else body += 2;
    } else {
        body = resp;
    }

    cJSON *api_json = cJSON_Parse(body);
    free(resp);
    if (!api_json) {
        in_sync = 0;
        return;
    }

    cJSON *models_arr = cJSON_GetObjectItemCaseSensitive(api_json, "models");
    if (!models_arr) models_arr = cJSON_GetObjectItemCaseSensitive(api_json, "data");
    if (!models_arr || !cJSON_IsArray(models_arr)) {
        cJSON_Delete(api_json);
        in_sync = 0;
        return;
    }

    cJSON *prime_models = cJSON_CreateArray();
    cJSON *item = NULL;
    char best_model_id[256] = "";
    int best_priority = 2147483647;
    int gpt_context_window = 0;
    int best_gpt_priority = 2147483647;
    int fallback_gpt_context_window = 0;
    int best_fallback_gpt_priority = 2147483647;
    int best_any_context_window = 0;
    int best_any_cw_priority = 2147483647;
    int best_any_max_tokens = 0;
    int best_any_mt_priority = 2147483647;

    cJSON_ArrayForEach(item, models_arr) {
        const char *id = NULL;
        const char *name = NULL;
        int context_window = 0;
        int max_tokens = 0;
        cJSON *input_arr = NULL;

        cJSON *vis_obj = cJSON_GetObjectItemCaseSensitive(item, "visibility");
        if (vis_obj && cJSON_IsString(vis_obj) && vis_obj->valuestring && strcasecmp(vis_obj->valuestring, "hide") == 0) {
            continue;
        }

        cJSON *id_obj = cJSON_GetObjectItemCaseSensitive(item, "id");
        if (!id_obj) id_obj = cJSON_GetObjectItemCaseSensitive(item, "slug");
        if (id_obj && cJSON_IsString(id_obj) && id_obj->valuestring[0]) {
            id = id_obj->valuestring;
        }
        if (!id) continue;

        cJSON *prio_obj = cJSON_GetObjectItemCaseSensitive(item, "priority");
        int prio = (prio_obj && cJSON_IsNumber(prio_obj)) ? prio_obj->valueint : 999999;
        if (prio < best_priority || best_model_id[0] == 0) {
            best_priority = prio;
            snprintf(best_model_id, sizeof(best_model_id), "%s", id);
        }

        cJSON *name_obj = cJSON_GetObjectItemCaseSensitive(item, "display_name");
        if (!name_obj) name_obj = cJSON_GetObjectItemCaseSensitive(item, "name");
        if (name_obj && cJSON_IsString(name_obj) && name_obj->valuestring[0]) {
            name = name_obj->valuestring;
        } else {
            name = id;
        }

        cJSON *cw_obj = cJSON_GetObjectItemCaseSensitive(item, "context_window");
        if (!cw_obj) cw_obj = cJSON_GetObjectItemCaseSensitive(item, "max_context_window");
        if (!cw_obj) cw_obj = cJSON_GetObjectItemCaseSensitive(item, "contextWindow");
        if (cw_obj && cJSON_IsNumber(cw_obj) && cw_obj->valueint > 0) {
            context_window = cw_obj->valueint;
            if (prio < best_any_cw_priority || best_any_context_window <= 0) {
                best_any_cw_priority = prio;
                best_any_context_window = context_window;
            }
            if (is_reference_gpt_model(id)) {
                if (prio < best_gpt_priority || gpt_context_window <= 0) {
                    best_gpt_priority = prio;
                    gpt_context_window = context_window;
                }
            } else if (strncasecmp(id, "gpt-", 4) == 0 || strcasestr(id, "gpt") != NULL) {
                if (prio < best_fallback_gpt_priority || fallback_gpt_context_window <= 0) {
                    best_fallback_gpt_priority = prio;
                    fallback_gpt_context_window = context_window;
                }
            }
        }

        cJSON *mt_obj = cJSON_GetObjectItemCaseSensitive(item, "max_tokens");
        if (!mt_obj) mt_obj = cJSON_GetObjectItemCaseSensitive(item, "max_output_tokens");
        if (!mt_obj) mt_obj = cJSON_GetObjectItemCaseSensitive(item, "max_completion_tokens");
        if (!mt_obj) mt_obj = cJSON_GetObjectItemCaseSensitive(item, "maxTokens");
        if (mt_obj && cJSON_IsNumber(mt_obj) && mt_obj->valueint > 0) {
            max_tokens = mt_obj->valueint;
            if (prio < best_any_mt_priority || best_any_max_tokens <= 0) {
                best_any_mt_priority = prio;
                best_any_max_tokens = max_tokens;
            }
        }

        input_arr = cJSON_GetObjectItemCaseSensitive(item, "input_modalities");
        if (!input_arr) input_arr = cJSON_GetObjectItemCaseSensitive(item, "input");

        cJSON *levels_arr = cJSON_GetObjectItemCaseSensitive(item, "supported_reasoning_levels");
        if (!levels_arr) levels_arr = cJSON_GetObjectItemCaseSensitive(item, "supportedReasoningLevels");

        int has_none = 0;
        int has_minimal = 0;
        int has_low = 0;
        int has_medium = 0;
        int has_high = 0;
        int has_xhigh = 0;
        int has_max = 0;
        int has_ultra = 0;
        int total_efforts = 0;

        if (levels_arr && cJSON_IsArray(levels_arr)) {
            cJSON *lvl_item = NULL;
            cJSON_ArrayForEach(lvl_item, levels_arr) {
                const char *effort = NULL;
                if (cJSON_IsString(lvl_item) && lvl_item->valuestring && lvl_item->valuestring[0]) {
                    effort = lvl_item->valuestring;
                } else if (cJSON_IsObject(lvl_item)) {
                    cJSON *eff_obj = cJSON_GetObjectItemCaseSensitive(lvl_item, "effort");
                    if (eff_obj && cJSON_IsString(eff_obj) && eff_obj->valuestring && eff_obj->valuestring[0]) {
                        effort = eff_obj->valuestring;
                    }
                }
                if (effort) {
                    if (strcasecmp(effort, "none") == 0) has_none = 1;
                    else if (strcasecmp(effort, "minimal") == 0) has_minimal = 1;
                    else if (strcasecmp(effort, "low") == 0) has_low = 1;
                    else if (strcasecmp(effort, "medium") == 0) has_medium = 1;
                    else if (strcasecmp(effort, "high") == 0) has_high = 1;
                    else if (strcasecmp(effort, "xhigh") == 0) has_xhigh = 1;
                    else if (strcasecmp(effort, "max") == 0) has_max = 1;
                    else if (strcasecmp(effort, "ultra") == 0) has_ultra = 1;
                    total_efforts++;
                }
            }
        }

        int reasoning = (total_efforts > 0 && (has_minimal || has_low || has_medium || has_high || has_xhigh || has_max || has_ultra));
        if (!reasoning && levels_arr == NULL) {
            cJSON *reas_obj = cJSON_GetObjectItemCaseSensitive(item, "reasoning");
            if (reas_obj && cJSON_IsTrue(reas_obj)) {
                reasoning = 1;
                has_low = 1;
                has_medium = 1;
                has_high = 1;
            }
        }

        cJSON *m = cJSON_CreateObject();
        cJSON_AddStringToObject(m, "id", id);
        cJSON_AddStringToObject(m, "name", name);
        cJSON_AddBoolToObject(m, "reasoning", reasoning);

        if (reasoning) {
            cJSON *compat = cJSON_CreateObject();
            cJSON_AddBoolToObject(compat, "supportsReasoningEffort", 1);
            cJSON_AddItemToObject(m, "compat", compat);

            cJSON *tlm = cJSON_CreateObject();
            if (has_none) cJSON_AddStringToObject(tlm, "off", "none");
            else cJSON_AddNullToObject(tlm, "off");

            if (has_minimal) cJSON_AddStringToObject(tlm, "minimal", "minimal");
            else cJSON_AddNullToObject(tlm, "minimal");

            if (has_low) cJSON_AddStringToObject(tlm, "low", "low");
            else cJSON_AddNullToObject(tlm, "low");

            if (has_medium) cJSON_AddStringToObject(tlm, "medium", "medium");
            else cJSON_AddNullToObject(tlm, "medium");

            if (has_high) cJSON_AddStringToObject(tlm, "high", "high");
            else cJSON_AddNullToObject(tlm, "high");

            if (has_xhigh) cJSON_AddStringToObject(tlm, "xhigh", "xhigh");
            else cJSON_AddNullToObject(tlm, "xhigh");

            if (has_max || has_ultra) cJSON_AddStringToObject(tlm, "max", has_max ? "max" : "ultra");
            else cJSON_AddNullToObject(tlm, "max");

            cJSON_AddItemToObject(m, "thinkingLevelMap", tlm);
        }

        cJSON *m_in = cJSON_CreateArray();
        if (input_arr && cJSON_IsArray(input_arr) && cJSON_GetArraySize(input_arr) > 0) {
            cJSON *mod = NULL;
            cJSON_ArrayForEach(mod, input_arr) {
                if (cJSON_IsString(mod) && mod->valuestring[0]) {
                    cJSON_AddItemToArray(m_in, cJSON_CreateString(mod->valuestring));
                }
            }
        } else {
            cJSON_AddItemToArray(m_in, cJSON_CreateString("text"));
            cJSON_AddItemToArray(m_in, cJSON_CreateString("image"));
        }
        cJSON_AddItemToObject(m, "input", m_in);
        cJSON_AddNumberToObject(m, "contextWindow", context_window);
        cJSON_AddNumberToObject(m, "maxTokens", max_tokens);

        cJSON_AddItemToArray(prime_models, m);
    }
    cJSON_Delete(api_json);

    if (cJSON_GetArraySize(prime_models) == 0) {
        cJSON_Delete(prime_models);
        in_sync = 0;
        return;
    }

    char models_path[1024];
    snprintf(models_path, sizeof(models_path), "%s/models.json", agent_dir);

    cJSON *root = NULL;
    char *existing_models = read_file_to_string(models_path, 20 * 1024 * 1024);
    if (existing_models) {
        root = cJSON_Parse(existing_models);
        free(existing_models);
    }
    if (!root || !cJSON_IsObject(root)) {
        if (root) cJSON_Delete(root);
        root = cJSON_CreateObject();
    }

    cJSON *providers = cJSON_GetObjectItemCaseSensitive(root, "providers");
    if (!providers || !cJSON_IsObject(providers)) {
        if (providers) cJSON_DeleteItemFromObject(root, "providers");
        providers = cJSON_CreateObject();
        cJSON_AddItemToObject(root, "providers", providers);
    }

    cJSON *prov = cJSON_GetObjectItemCaseSensitive(providers, providerId);
    if (prov) {
        if (gpt_context_window <= 0) {
            cJSON *prev_models = cJSON_GetObjectItemCaseSensitive(prov, "models");
            if (prev_models && cJSON_IsArray(prev_models)) {
                cJSON *pm = NULL;
                cJSON_ArrayForEach(pm, prev_models) {
                    cJSON *pm_id = cJSON_GetObjectItemCaseSensitive(pm, "id");
                    cJSON *pm_cw = cJSON_GetObjectItemCaseSensitive(pm, "contextWindow");
                    if (pm_id && cJSON_IsString(pm_id) && is_reference_gpt_model(pm_id->valuestring) &&
                        pm_cw && cJSON_IsNumber(pm_cw) && pm_cw->valueint > 0) {
                        gpt_context_window = pm_cw->valueint;
                        break;
                    }
                }
            }
        }
        cJSON_DeleteItemFromObject(providers, providerId);
    }

    int effective_gpt_cw = (gpt_context_window > 0) ? gpt_context_window : fallback_gpt_context_window;
    int fallback_cw = (effective_gpt_cw > 0) ? effective_gpt_cw : best_any_context_window;
    cJSON *norm_item = NULL;
    cJSON_ArrayForEach(norm_item, prime_models) {
        cJSON *norm_id = cJSON_GetObjectItemCaseSensitive(norm_item, "id");
        cJSON *norm_cw = cJSON_GetObjectItemCaseSensitive(norm_item, "contextWindow");
        cJSON *norm_mt = cJSON_GetObjectItemCaseSensitive(norm_item, "maxTokens");
        if (norm_cw && cJSON_IsNumber(norm_cw)) {
            if (norm_cw->valueint <= 0 && fallback_cw > 0) {
                cJSON_SetNumberValue(norm_cw, fallback_cw);
            }
            if (clamp_gemini_context && effective_gpt_cw > 0 && norm_id && cJSON_IsString(norm_id) && norm_id->valuestring &&
                strcasestr(norm_id->valuestring, "gemini") != NULL) {
                if (norm_cw->valueint <= 0 || norm_cw->valueint > effective_gpt_cw) {
                    cJSON_SetNumberValue(norm_cw, effective_gpt_cw);
                }
            }
        }
        if (norm_mt && cJSON_IsNumber(norm_mt) && norm_mt->valueint <= 0 && best_any_max_tokens > 0) {
            cJSON_SetNumberValue(norm_mt, best_any_max_tokens);
        }
    }

    // Synchronize ~/.prime/agent/settings.json
    char settings_path[1024];
    snprintf(settings_path, sizeof(settings_path), "%s/settings.json", agent_dir);
    char *settings_str = read_file_to_string(settings_path, 1024 * 1024);
    cJSON *settings_root = settings_str ? cJSON_Parse(settings_str) : NULL;
    if (settings_str) free(settings_str);
    if (!settings_root || !cJSON_IsObject(settings_root)) {
        if (settings_root) cJSON_Delete(settings_root);
        settings_root = cJSON_CreateObject();
    }

    int settings_modified = 0;

    cJSON *dp_obj = cJSON_GetObjectItemCaseSensitive(settings_root, "defaultProvider");
    if (!dp_obj || !cJSON_IsString(dp_obj) || strcmp(dp_obj->valuestring, providerId) != 0) {
        if (dp_obj) cJSON_DeleteItemFromObject(settings_root, "defaultProvider");
        cJSON_AddStringToObject(settings_root, "defaultProvider", providerId);
        settings_modified = 1;
    }

    char pfx[256];
    snprintf(pfx, sizeof(pfx), "%s/", providerId);
    size_t pfx_len = strlen(pfx);

    cJSON *dm_obj = cJSON_GetObjectItemCaseSensitive(settings_root, "defaultModel");
    int default_model_valid = 0;

    if (dm_obj && cJSON_IsString(dm_obj) && dm_obj->valuestring && dm_obj->valuestring[0]) {
        const char *cur = dm_obj->valuestring;
        const char *cur_bare = cur;
        if (strncmp(cur, pfx, pfx_len) == 0) {
            cur_bare = cur + pfx_len;
        }

        cJSON *chk = NULL;
        cJSON_ArrayForEach(chk, prime_models) {
            cJSON *chk_id = cJSON_GetObjectItemCaseSensitive(chk, "id");
            if (chk_id && cJSON_IsString(chk_id) && chk_id->valuestring && strcmp(chk_id->valuestring, cur_bare) == 0) {
                default_model_valid = 1;
                break;
            }
        }
    }

    if (!default_model_valid && best_model_id[0] != 0) {
        char new_def[512];
        snprintf(new_def, sizeof(new_def), "%s/%s", providerId, best_model_id);
        if (dm_obj) cJSON_DeleteItemFromObject(settings_root, "defaultModel");
        cJSON_AddStringToObject(settings_root, "defaultModel", new_def);
        settings_modified = 1;
    }

    cJSON *recent_arr = cJSON_GetObjectItemCaseSensitive(settings_root, "recentModels");
    if (recent_arr && cJSON_IsArray(recent_arr)) {
        cJSON *new_recent = cJSON_CreateArray();
        cJSON *rec_item = NULL;
        int recent_changed = 0;
        cJSON_ArrayForEach(rec_item, recent_arr) {
            if (!cJSON_IsString(rec_item) || !rec_item->valuestring) {
                recent_changed = 1;
                continue;
            }
            const char *r_str = rec_item->valuestring;
            if (strncmp(r_str, pfx, pfx_len) == 0) {
                const char *r_bare = r_str + pfx_len;
                int found = 0;
                cJSON *chk = NULL;
                cJSON_ArrayForEach(chk, prime_models) {
                    cJSON *chk_id = cJSON_GetObjectItemCaseSensitive(chk, "id");
                    if (chk_id && cJSON_IsString(chk_id) && chk_id->valuestring && strcmp(chk_id->valuestring, r_bare) == 0) {
                        found = 1;
                        break;
                    }
                }
                if (found) {
                    cJSON_AddItemToArray(new_recent, cJSON_CreateString(r_str));
                } else {
                    recent_changed = 1;
                }
            } else {
                cJSON_AddItemToArray(new_recent, cJSON_CreateString(r_str));
            }
        }
        if (recent_changed) {
            cJSON_DeleteItemFromObject(settings_root, "recentModels");
            cJSON_AddItemToObject(settings_root, "recentModels", new_recent);
            settings_modified = 1;
        } else {
            cJSON_Delete(new_recent);
        }
    }

    if (settings_modified) {
        char settings_tmp[1024];
        snprintf(settings_tmp, sizeof(settings_tmp), "%s/settings.json.tmp.%d", agent_dir, (int)getpid());
        char *settings_out = cJSON_Print(settings_root);
        if (settings_out) {
            FILE *sf = fopen(settings_tmp, "wb");
            if (sf) {
                fwrite(settings_out, 1, strlen(settings_out), sf);
                fclose(sf);
                rename(settings_tmp, settings_path);
            } else {
                unlink(settings_tmp);
            }
            cJSON_free(settings_out);
        }
    }
    cJSON_Delete(settings_root);

    prov = cJSON_CreateObject();
    cJSON_AddStringToObject(prov, "name", providerName);
    cJSON_AddStringToObject(prov, "api", apiProtocol);
    cJSON_AddStringToObject(prov, "baseUrl", baseUrl_v1);
    cJSON_AddStringToObject(prov, "apiKey", apiKey);
    cJSON_AddItemToObject(prov, "models", prime_models);
    cJSON_AddItemToObject(providers, providerId, prov);

    if (strcmp(providerId, "gemini") != 0) {
        cJSON *gemini_prov = cJSON_GetObjectItemCaseSensitive(providers, "gemini");
        if (gemini_prov) {
            cJSON_DeleteItemFromObject(providers, "gemini");
        }

        cJSON *gemini_models = cJSON_CreateArray();
        cJSON *m_item = NULL;
        cJSON_ArrayForEach(m_item, prime_models) {
            cJSON *id_obj = cJSON_GetObjectItemCaseSensitive(m_item, "id");
            if (id_obj && cJSON_IsString(id_obj) && id_obj->valuestring) {
                if (strcasestr(id_obj->valuestring, "gemini") != NULL) {
                    cJSON *m_dup = cJSON_Duplicate(m_item, 1);
                    if (m_dup) {
                        cJSON_AddStringToObject(m_dup, "api", "google-generative-ai");
                        int insert_index = 0;
                        cJSON *existing_model = NULL;
                        cJSON_ArrayForEach(existing_model, gemini_models) {
                            cJSON *existing_id = cJSON_GetObjectItemCaseSensitive(existing_model, "id");
                            if (gemini_model_precedes(id_obj->valuestring, existing_id->valuestring)) break;
                            insert_index++;
                        }
                        if (!cJSON_InsertItemInArray(gemini_models, insert_index, m_dup)) {
                            cJSON_Delete(m_dup);
                        }
                    }
                }
            }
        }

        gemini_prov = cJSON_CreateObject();
        cJSON_AddStringToObject(gemini_prov, "name", "CLIProxyAPI Gemini");
        cJSON_AddStringToObject(gemini_prov, "api", "google-generative-ai");
        cJSON_AddStringToObject(gemini_prov, "baseUrl", baseUrl_v1beta);
        cJSON_AddStringToObject(gemini_prov, "apiKey", apiKey);
        cJSON_AddItemToObject(gemini_prov, "models", gemini_models);
        cJSON_AddItemToObject(providers, "gemini", gemini_prov);
    }

    char tmp_path[1024];
    snprintf(tmp_path, sizeof(tmp_path), "%s/models.json.tmp.%d", agent_dir, (int)getpid());

    char *out_str = cJSON_Print(root);
    cJSON_Delete(root);
    if (out_str) {
        FILE *out_f = fopen(tmp_path, "wb");
        if (out_f) {
            fwrite(out_str, 1, strlen(out_str), out_f);
            fclose(out_f);
            rename(tmp_path, models_path);
        } else {
            unlink(tmp_path);
        }
        cJSON_free(out_str);
    }

    // Ensure auth.json has provider credentials
    char auth_path[1024];
    snprintf(auth_path, sizeof(auth_path), "%s/auth.json", agent_dir);
    char *auth_str = read_file_to_string(auth_path, 1024 * 1024);
    cJSON *auth_root = auth_str ? cJSON_Parse(auth_str) : NULL;
    if (auth_str) free(auth_str);
    if (!auth_root || !cJSON_IsObject(auth_root)) {
        if (auth_root) cJSON_Delete(auth_root);
        auth_root = cJSON_CreateObject();
    }
    int auth_modified = 0;
    cJSON *cpa_auth = cJSON_GetObjectItemCaseSensitive(auth_root, providerId);
    if (!cpa_auth) {
        cpa_auth = cJSON_CreateObject();
        cJSON_AddStringToObject(cpa_auth, "type", "oauth");
        char refresh_buf[512];
        snprintf(refresh_buf, sizeof(refresh_buf), "{\"baseUrl\": \"%s\"}", baseUrl);
        cJSON_AddStringToObject(cpa_auth, "refresh", refresh_buf);
        cJSON_AddStringToObject(cpa_auth, "access", apiKey);
        cJSON_AddNumberToObject(cpa_auth, "expires", 4943095853272.0);
        cJSON_AddItemToObject(auth_root, providerId, cpa_auth);
        auth_modified = 1;
    }

    if (strcmp(providerId, "gemini") != 0) {
        cJSON *gem_auth = cJSON_GetObjectItemCaseSensitive(auth_root, "gemini");
        if (!gem_auth) {
            gem_auth = cJSON_CreateObject();
            cJSON_AddStringToObject(gem_auth, "type", "api_key");
            cJSON_AddStringToObject(gem_auth, "key", apiKey);
            cJSON_AddItemToObject(auth_root, "gemini", gem_auth);
            auth_modified = 1;
        } else {
            cJSON *k_item = cJSON_GetObjectItemCaseSensitive(gem_auth, "key");
            if (!k_item || !cJSON_IsString(k_item) || strcmp(k_item->valuestring, apiKey) != 0) {
                cJSON_DeleteItemFromObject(gem_auth, "key");
                cJSON_AddStringToObject(gem_auth, "key", apiKey);
                auth_modified = 1;
            }
        }
    }

    if (auth_modified) {
        char *auth_out = cJSON_Print(auth_root);
        if (auth_out) {
            char auth_tmp[1024];
            snprintf(auth_tmp, sizeof(auth_tmp), "%s/auth.json.tmp.%d", agent_dir, (int)getpid());
            FILE *af = fopen(auth_tmp, "wb");
            if (af) {
                fwrite(auth_out, 1, strlen(auth_out), af);
                fclose(af);
                rename(auth_tmp, auth_path);
            } else {
                unlink(auth_tmp);
            }
            cJSON_free(auth_out);
        }
    }
    cJSON_Delete(auth_root);


    in_sync = 0;
}

__attribute__((constructor)) static void cliproxyapi_sync_ctor(void) {
    real_open = dlsym(RTLD_NEXT, "open");
    real_openat = dlsym(RTLD_NEXT, "openat");
    if (is_prime_agent_process()) {
        sync_models_if_needed();
    }
}

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wnonnull-compare"

int open(const char *pathname, int flags, ...) {
    mode_t mode = 0;
    if (flags & O_CREAT) {
        va_list args;
        va_start(args, flags);
        mode = va_arg(args, mode_t);
        va_end(args);
    }
    if (!real_open) real_open = dlsym(RTLD_NEXT, "open");

    if (!in_sync && pathname != NULL && strstr(pathname, "models.json") != NULL &&
        !(flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC))) {
        if (is_prime_agent_process()) {
            sync_models_if_needed();
        }
    }

    if (flags & O_CREAT) return real_open(pathname, flags, mode);
    return real_open(pathname, flags);
}

int openat(int dirfd, const char *pathname, int flags, ...) {
    mode_t mode = 0;
    if (flags & O_CREAT) {
        va_list args;
        va_start(args, flags);
        mode = va_arg(args, mode_t);
        va_end(args);
    }
    if (!real_openat) real_openat = dlsym(RTLD_NEXT, "openat");

    if (!in_sync && pathname != NULL && strstr(pathname, "models.json") != NULL &&
        !(flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC))) {
        if (is_prime_agent_process()) {
            sync_models_if_needed();
        }
    }

    if (flags & O_CREAT) return real_openat(dirfd, pathname, flags, mode);
    return real_openat(dirfd, pathname, flags);
}

#pragma GCC diagnostic pop
