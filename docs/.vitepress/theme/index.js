// VitePress's default theme, with the version switcher beside the logo, an outline that follows the reader, code and
// the install command in the home page's hero, a link to report a problem under each page, the "Copy page" button of
// vitepress-plugin-llms (config.js), and the diagrams of ```mermaid blocks
import DefaultTheme from 'vitepress/theme';
import CopyOrDownloadAsMarkdownButtons from 'vitepress-plugin-llms/vitepress-components/CopyOrDownloadAsMarkdownButtons.vue';
import { defineAsyncComponent, defineComponent, h, onMounted, onUnmounted } from 'vue';
import HeroCode from '../../snippets/hero.md';
import InstallCommand from './install_command.vue';
import ReportProblem from './report_problem.vue';
import VersionSwitcher from './version_switcher.vue';
// oxlint-disable-next-line import/no-unassigned-import -- a stylesheet: Vite adds it to the page
import './custom.css';

/**
 * Keeps the active entry of the outline in view. The outline of a long page, such as the API's, is taller than the
 * screen, and the default theme marks the entry of the section on screen without scrolling the outline to it. After
 * a scroll of the page, an active entry outside the middle half of the outline is scrolled to its middle.
 */
function followOutline() {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;

    const reveal = () => {
        clearTimeout(timer);
        // After the default theme's own scroll handler (100 ms) has moved the mark
        timer = setTimeout(() => {
            const link = document.querySelector('.VPDocAsideOutline .outline-link.active');
            const box = link?.closest('.aside-container');

            if (!link || !box) {
                return;
            }

            const [entry, outline] = [link.getBoundingClientRect(), box.getBoundingClientRect()];
            const middle = outline.top + (outline.height / 2);

            if (Math.abs(entry.top - middle) > outline.height / 4) {
                box.scrollTop += entry.top - middle;
            }
        }, 150);
    };

    onMounted(() => globalThis.addEventListener('scroll', reveal, { passive: true }));
    onUnmounted(() => {
        globalThis.removeEventListener('scroll', reveal);
        clearTimeout(timer);
    });
}

const Layout = defineComponent({
    setup() {
        followOutline();

        return () => h(DefaultTheme.Layout, null, {
            'nav-bar-title-after': () => h(VersionSwitcher),
            // A Markdown file, so that Shiki colours the code as on the other pages; vp-doc gives it their style
            'home-hero-image': () => h('div', { class: 'vp-doc sqlane-hero-code' }, h(HeroCode)),
            'home-hero-actions-after': () => h(InstallCommand),
            'doc-footer-before': () => h(ReportProblem),
        });
    },
});

/** @type {import('vitepress').Theme} */
export default {
    extends: DefaultTheme,
    Layout,
    enhanceApp({ app }) {
        app.component('CopyOrDownloadAsMarkdownButtons', CopyOrDownloadAsMarkdownButtons);
        // Async: VitePress preloads on every page what the theme imports, even with import(), but not the imports of
        // those. So the small component is preloaded, and mermaid, which it imports, loads only where a diagram is.
        app.component('MermaidDiagram', defineAsyncComponent(() => import('./mermaid_diagram.vue')));
    },
};
