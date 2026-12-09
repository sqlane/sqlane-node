// VitePress's default theme, with the version switcher beside the logo
import DefaultTheme from 'vitepress/theme';
import { h } from 'vue';
import VersionSwitcher from './version_switcher.vue';
// oxlint-disable-next-line import/no-unassigned-import -- a stylesheet: Vite adds it to the page
import './custom.css';

/** @type {import('vitepress').Theme} */
export default {
    extends: DefaultTheme,
    Layout: () => h(DefaultTheme.Layout, null, { 'nav-bar-title-after': () => h(VersionSwitcher) }),
};
