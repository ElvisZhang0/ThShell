/**
 * Vite 资源后缀的类型声明。
 * tsconfig.web.json 里没有引 vite/client，所以 `?raw` 这类导入要自己补一份，
 * 否则 vue-tsc 会报 "找不到模块"。
 */
declare module '*?raw' {
  const content: string
  export default content
}

declare module '*?url' {
  const url: string
  export default url
}

/**
 * 直接 import 的图片资源：Vite 会把它拷到 dist/assets 并返回带 hash 的 URL。
 * 打赏收款码就走这条路（file:// 下不能用绝对路径读 src 里的文件）。
 */
declare module '*.jpg' {
  const url: string
  export default url
}

declare module '*.png' {
  const url: string
  export default url
}

declare module '*.svg' {
  const url: string
  export default url
}
