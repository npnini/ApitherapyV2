declare module '*.module.css' {
  const classes: { readonly [key: string]: string };
  export default classes;
}

// Vite: "import x from 'file?url'" gives the file's served URL (used for the pdf.js worker)
declare module '*?url' {
  const url: string;
  export default url;
}
