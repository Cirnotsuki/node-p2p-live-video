// pm2 生产托管配置（家宽机上：pm2 start lib/ecosystem.config.js）
// 本文件位于 lib/，宿主机根为上一级，故 script/cwd 均按 ../ 指回 home 根
module.exports = {
  apps: [
    {
      name: 'home-origin',
      script: '../index.js',
      cwd: require('path').join(__dirname, '..'),
      max_restarts: 100,
      restart_delay: 3000,
    },
  ],
};
