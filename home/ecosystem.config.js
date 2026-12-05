// pm2 生产托管配置（家宽机上：pm2 start ecosystem.config.js）
module.exports = {
  apps: [
    {
      name: 'home-origin',
      script: 'index.js',
      cwd: __dirname,
      max_restarts: 100,
      restart_delay: 3000,
    },
  ],
};
