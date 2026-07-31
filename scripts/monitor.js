// 决策层终端监控入口
// 用法: npm run monitor
import "dotenv/config";
import { startMonitor } from "./monitor/app.js";

try {
  await startMonitor();
} catch (error) {
  console.error("监控器启动失败:", error);
  process.exitCode = 1;
}
