/**
 * Capacitor configuration for the Orqestria Remote Control companion app
 * (`com.orqestria.remote` — iOS App Store & Google Play).
 */
export interface CapacitorMobileConfig {
  appId: string;
  appName: string;
  webDir: string;
  server: {
    iosScheme: string;
    androidScheme: string;
  };
  plugins: {
    PushNotifications: {
      presentationOptions: Array<'badge' | 'sound' | 'alert'>;
    };
  };
}

const config: CapacitorMobileConfig = {
  appId: 'com.orqestria.remote',
  appName: 'Orqestria Remote',
  webDir: 'dist',
  server: {
    iosScheme: 'orqestria',
    androidScheme: 'https',
  },
  plugins: {
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert'],
    },
  },
};

export default config;
