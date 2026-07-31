/** @type {import('next').NextConfig} */
// output:'export' - packages/web is served as static files by Caddy (deploy/03-deploy.sh
// §5, deploy/PHASE7_RUNBOOK.md §5), not run as a Node server. trailingSlash:true makes
// each route export as <route>/index.html rather than <route>.html, which is what lets
// Caddy's file_server resolve directory requests without extra rewrite rules.
const nextConfig = { output: "export", trailingSlash: true };

export default nextConfig;
