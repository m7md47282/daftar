package com.trenaza.app;

import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;

/**
 * «Share → Trenaza» (2026-12-02). Files shared to the app from WhatsApp, Gmail, Files and so on arrive here as an
 * Android SEND / SEND_MULTIPLE intent. They are read once into memory (at most 10, each at most 10 MB, as the chat
 * allows) and kept until the chat screen takes them with take(); a share while the app is open also fires "shared".
 * Shared text (a message, a link) comes along as text.
 */
@CapacitorPlugin(name = "ShareIn")
public class ShareInPlugin extends Plugin {
    private static final int MAX_FILES = 10;
    private static final long MAX_BYTES = 10L * 1024 * 1024;
    private static JSObject pending;

    /** Called by MainActivity for the launch intent and for every new one. */
    static void receive(Intent intent, ContentResolver resolver, ShareInPlugin live) {
        if (intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return;
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri one = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (one != null) uris.add(one);
        } else {
            ArrayList<Uri> many = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (many != null) uris.addAll(many);
        }
        JSArray files = new JSArray();
        JSArray skipped = new JSArray();
        for (Uri uri : uris) {
            if (files.length() >= MAX_FILES) { skipped.put(nameOf(resolver, uri)); continue; }
            String name = nameOf(resolver, uri);
            try (InputStream in = resolver.openInputStream(uri)) {
                if (in == null) { skipped.put(name); continue; }
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[64 * 1024];
                long total = 0; int n; boolean big = false;
                while ((n = in.read(buf)) != -1) {
                    total += n;
                    if (total > MAX_BYTES) { big = true; break; }
                    out.write(buf, 0, n);
                }
                if (big) { skipped.put(name); continue; }
                JSObject f = new JSObject();
                f.put("name", name);
                String mime = resolver.getType(uri);
                f.put("mime", mime != null ? mime : intent.getType());
                f.put("data", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
                files.put(f);
            } catch (Exception e) {
                skipped.put(name);
            }
        }
        JSObject share = new JSObject();
        share.put("files", files);
        share.put("skipped", skipped);
        String text = intent.getStringExtra(Intent.EXTRA_TEXT);
        share.put("text", text != null ? text : "");
        intent.setAction(Intent.ACTION_MAIN); // handled once, not again when the activity is recreated
        if (files.length() == 0 && (text == null || text.isEmpty()) && skipped.length() == 0) return;
        pending = share;
        if (live != null) live.notifyListeners("shared", new JSObject(), true);
    }

    private static String nameOf(ContentResolver resolver, Uri uri) {
        try (Cursor c = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                String n = c.getString(0);
                if (n != null && !n.isEmpty()) return n;
            }
        } catch (Exception ignored) { }
        String last = uri.getLastPathSegment();
        return last != null ? last : "ملف";
    }

    /** The files waiting to be put in a chat, once: a second call gets nothing. */
    @PluginMethod
    public void take(PluginCall call) {
        JSObject out = pending != null ? pending : new JSObject();
        pending = null;
        call.resolve(out);
    }
}
