/** @type {import('next').NextConfig} */
const nextConfig = {
  allowedDevOrigins: ['10.192.174.235'],
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: 'apis.mappls.com' },
      { protocol: 'https', hostname: 'maps.mappls.com' },
    ],
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          {
            key: 'Content-Security-Policy',
            value: [
              "default-src 'self'",
              "script-src 'self' blob: 'unsafe-inline' 'unsafe-eval' https://apis.mappls.com https://maps.mappls.com https://*.daily.co https://c.daily.co https://*.vapi.ai",
              "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://apis.mappls.com",
              "img-src 'self' data: blob: https://apis.mappls.com https://maps.mappls.com https://*.mappls.com",
              "font-src 'self' data: https://fonts.gstatic.com https://apis.mappls.com",
              "connect-src 'self' https://*.mappls.com https://*.supabase.co wss://*.supabase.co https://api.vapi.ai wss://api.vapi.ai https://*.daily.co wss://*.daily.co https://c.daily.co https://*.twilio.com wss://*.twilio.com",
              "media-src 'self' blob: https://*.daily.co https://*.vapi.ai",
              "worker-src 'self' blob: 'unsafe-eval' https://c.daily.co https://*.daily.co https://*.vapi.ai",
              "frame-src 'self' https://*.daily.co",
            ].join('; '),
          },
        ],
      },
    ];
  },
};

export default nextConfig;
