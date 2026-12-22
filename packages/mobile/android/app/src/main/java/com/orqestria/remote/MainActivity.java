package com.orqestria.remote;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(OrqestriaKeychainPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @CapacitorPlugin(name = "OrqestriaKeychain")
    public static class OrqestriaKeychainPlugin extends Plugin {
        private static final String PREFS = "com.orqestria.remote.e2ee";

        private SharedPreferences prefs() {
            return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        }

        @PluginMethod
        public void get(PluginCall call) {
            String key = call.getString("key");
            if (key == null) {
                call.reject("Missing key");
                return;
            }
            JSObject ret = new JSObject();
            ret.put("value", prefs().getString(key, null));
            call.resolve(ret);
        }

        @PluginMethod
        public void set(PluginCall call) {
            String key = call.getString("key");
            String value = call.getString("value");
            if (key == null || value == null) {
                call.reject("Missing key or value");
                return;
            }
            prefs().edit().putString(key, value).apply();
            call.resolve();
        }

        @PluginMethod
        public void remove(PluginCall call) {
            String key = call.getString("key");
            if (key == null) {
                call.reject("Missing key");
                return;
            }
            prefs().edit().remove(key).apply();
            call.resolve();
        }
    }
}
