module.exports = {
  apps: [
    {
      name: "mi",
      script: "dist/index.js",
      node_args: "--env-file=.env",
      cwd: __dirname,
      autorestart: true,
      max_restarts: 100,
      min_uptime: 5000,
      exp_backoff_restart_delay: 1000,
      max_memory_restart: "700M",
    },
  ],
};
