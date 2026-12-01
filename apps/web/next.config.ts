import type { NextConfig } from 'next';

const isDev = process.env.NODE_ENV !== 'production';
const apiUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
const wsUrl = process.env.NEXT_PUBLIC_WS_URL || apiUrl;
const wsConnectOrigin = wsUrl.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');

function buildRemotePatterns(): NonNullable<NextConfig['images']>['remotePatterns'] {
  const patterns: NonNullable<NextConfig['images']>['remotePatterns'] = [
    {
      protocol: 'http',
      hostname: 'localhost',
      port: '3001',
      pathname: '/api/**',
    },
    {
      protocol: 'https',
      hostname: 'lh3.googleusercontent.com',
      pathname: '/**',
    },
  ];
  try {
    const parsed = new URL(apiUrl);
    const protocol = parsed.protocol === 'https:' ? 'https' : 'http';
    const isDefaultLocal =
      protocol === 'http' && parsed.hostname === 'localhost' && parsed.port === '3001';
    if (!isDefaultLocal) {
      patterns.push({
        protocol,
        hostname: parsed.hostname,
        ...(parsed.port ? { port: parsed.port } : {}),
        pathname: '/api/**',
      });
    }
  } catch {
    // Ignore invalid build-time URL and keep default pattern.
  }
  return patterns;
}

const securityHeaders = [
  { key: 'X-DNS-Prefetch-Control', value: 'on' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  {
    key: 'Content-Security-Policy',
    value: [
      "default-src 'self'",
      isDev
        ? "script-src 'self' 'unsafe-eval' 'unsafe-inline'"
        : "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self' data:",
      `img-src 'self' data: blob: https: ${apiUrl}`,
      `connect-src 'self' ${apiUrl} ${wsConnectOrigin} wss: ws:`,
      "frame-ancestors 'none'",
      "object-src 'none'",
    ].join('; '),
  },
];

const nextConfig: NextConfig = {
  distDir: '.next',

  images: {
    remotePatterns: buildRemotePatterns(),
  },

  async headers() {
    return [{ source: '/(.*)', headers: securityHeaders }];
  },

  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: `${apiUrl}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
