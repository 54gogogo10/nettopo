/* Web 渲染层专用的宽松声明（仅 tsconfig.web 引用；Node 配置通过 exclude 排除本文件）
 *
 * shell-*.js 为浏览器脚本，但为了 Node 单测直接 require 纯函数，文件里保留了
 * `typeof module !== 'undefined'` 的双形态守卫。浏览器侧没有 @types/node，
 * 这里只补 CommonJS 的 module 形状，避免类型检查报「找不到 module」。
 */
declare var module: any;
