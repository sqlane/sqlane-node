// VitePress's default theme, with the version switcher beside the logo, and an outline that follows the reader
import DefaultTheme from 'vitepress/theme';
import { defineComponent, h, onMounted, onUnmounted } from 'vue';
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

        return () => h(DefaultTheme.Layout, null, { 'nav-bar-title-after': () => h(VersionSwitcher) });
    },
});

/** @type {import('vitepress').Theme} */
export default {
    extends: DefaultTheme,
    Layout,
};
