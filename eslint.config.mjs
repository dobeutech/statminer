import nextVitals from 'eslint-config-next/core-web-vitals';
const config = [...nextVitals, { ignores: ["coverage/**", "docs/**"] }];
export default config;
