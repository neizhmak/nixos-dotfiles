#include <gtk/gtk.h>
#include <gdk/gdkkeysyms.h>
#include <webkit2/webkit2.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void destroy_window_cb(GtkWidget *widget, gpointer data) {
    gtk_main_quit();
}

static gboolean close_web_view_cb(WebKitWebView *web_view, GtkWidget *window) {
    gtk_widget_destroy(window);
    return TRUE;
}

static gboolean key_press_event_cb(GtkWidget *widget, GdkEventKey *event, gpointer user_data) {
    WebKitWebView *web_view = WEBKIT_WEB_VIEW(user_data);
    guint state = event->state & gtk_accelerator_get_default_mod_mask();

    // F12: Toggle Inspector
    if (event->keyval == GDK_KEY_F12 && state == 0) {
        WebKitWebInspector *inspector = webkit_web_view_get_inspector(web_view);
        if (webkit_web_inspector_is_attached(inspector)) {
            webkit_web_inspector_close(inspector);
        } else {
            webkit_web_inspector_show(inspector);
        }
        return TRUE;
    }

    // Ctrl+R or F5: Reload
    if ((event->keyval == GDK_KEY_F5 && state == 0) ||
        ((event->keyval == GDK_KEY_r || event->keyval == GDK_KEY_R) && state == GDK_CONTROL_MASK)) {
        webkit_web_view_reload(web_view);
        return TRUE;
    }

    // Ctrl+Shift+R or Ctrl+F5: Reload bypass cache
    if ((event->keyval == GDK_KEY_F5 && state == GDK_CONTROL_MASK) ||
        ((event->keyval == GDK_KEY_r || event->keyval == GDK_KEY_R) &&
         state == (GDK_CONTROL_MASK | GDK_SHIFT_MASK))) {
        webkit_web_view_reload_bypass_cache(web_view);
        return TRUE;
    }

    // Ctrl+Q or Ctrl+W: Quit / Close window
    if (((event->keyval == GDK_KEY_q || event->keyval == GDK_KEY_Q) ||
         (event->keyval == GDK_KEY_w || event->keyval == GDK_KEY_W)) &&
        state == GDK_CONTROL_MASK) {
        gtk_widget_destroy(widget);
        return TRUE;
    }

    return FALSE;
}

static gboolean decide_policy_cb(WebKitWebView *web_view,
                                 WebKitPolicyDecision *decision,
                                 WebKitPolicyDecisionType decision_type,
                                 gpointer user_data) {
    if (decision_type == WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION) {
        WebKitNavigationPolicyDecision *nav_decision = WEBKIT_NAVIGATION_POLICY_DECISION(decision);
        WebKitNavigationAction *action = webkit_navigation_policy_decision_get_navigation_action(nav_decision);
        WebKitURIRequest *request = webkit_navigation_action_get_request(action);
        const gchar *uri = webkit_uri_request_get_uri(request);

        // Open external links in user's default external browser
        if (uri && (g_str_has_prefix(uri, "http://") || g_str_has_prefix(uri, "https://"))) {
            if (!g_str_has_prefix(uri, "http://127.0.0.1") &&
                !g_str_has_prefix(uri, "http://localhost") &&
                !g_str_has_prefix(uri, "https://localhost")) {
                gtk_show_uri_on_window(GTK_WINDOW(user_data), uri, GDK_CURRENT_TIME, NULL);
                webkit_policy_decision_ignore(decision);
                return TRUE;
            }
        }
    }
    return FALSE;
}

int main(int argc, char *argv[]) {
    g_set_prgname("optchat");
    g_set_application_name("OptChat");

    gtk_init(&argc, &argv);

    const char *url = (argc > 1 && argv[1][0] != '\0') ? argv[1] : "http://127.0.0.1:30141";
    const char *title = (argc > 2 && argv[2][0] != '\0') ? argv[2] : "OptChat";

    GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_window_set_title(GTK_WINDOW(window), title);
    gtk_window_set_default_size(GTK_WINDOW(window), 1280, 850);
    gtk_window_set_position(GTK_WINDOW(window), GTK_WIN_POS_CENTER);

    // Try named icon first
    gtk_window_set_default_icon_name("optchat");
    gtk_window_set_icon_name(GTK_WINDOW(window), "optchat");

    // Optional direct icon file fallback from environment
    const char *icon_path = getenv("OPTCHAT_ICON_PATH");
    if (icon_path && icon_path[0] != '\0') {
        gtk_window_set_icon_from_file(GTK_WINDOW(window), icon_path, NULL);
    }

    WebKitSettings *settings = webkit_settings_new();
    webkit_settings_set_enable_developer_extras(settings, TRUE);
    webkit_settings_set_enable_webgl(settings, TRUE);
    webkit_settings_set_enable_javascript(settings, TRUE);
    webkit_settings_set_javascript_can_open_windows_automatically(settings, TRUE);
    webkit_settings_set_user_agent_with_application_details(settings, "OptChatApp", "0.1.0");

    GtkWidget *web_view = g_object_new(WEBKIT_TYPE_WEB_VIEW,
                                       "settings", settings,
                                       NULL);

    gtk_container_add(GTK_CONTAINER(window), web_view);

    g_signal_connect(window, "destroy", G_CALLBACK(destroy_window_cb), NULL);
    g_signal_connect(window, "key-press-event", G_CALLBACK(key_press_event_cb), web_view);
    g_signal_connect(web_view, "close", G_CALLBACK(close_web_view_cb), window);
    g_signal_connect(web_view, "decide-policy", G_CALLBACK(decide_policy_cb), window);

    webkit_web_view_load_uri(WEBKIT_WEB_VIEW(web_view), url);

    gtk_widget_grab_focus(web_view);
    gtk_widget_show_all(window);

    gtk_main();
    return 0;
}
