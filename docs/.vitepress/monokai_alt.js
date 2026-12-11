// The code theme of dark mode: the maintainer's Zed theme "Monokai Alt" (with its settings overrides),
// mapped from Zed's tree-sitter captures to TextMate scopes. Light mode takes github-light-default.

// Zed's #f8f8f2, toned down 10% to match the page text
const FOREGROUND = '#e2e2dc';
// Zed's #f92672, lightened to reach 4.5:1 on the code background
const PINK = '#ff4f8b';
const GREEN = '#a6e22e';
const CYAN = '#66d9ef';
const PURPLE = '#ae81ff';
const YELLOW = '#e6db74';
const ORANGE = '#fd971f';
// Zed's #777777 (comments), lightened to reach 4.5:1 on the code background
const GREY = '#858585';
const DOC = '#d8d8d8';

/** @type {import('shiki').ThemeRegistration} */
const monokaiAlt = {
    name: 'monokai-alt',
    type: 'dark',
    colors: {
        'editor.background': '#21252b',
        'editor.foreground': FOREGROUND,
    },
    tokenColors: [
        { settings: { foreground: FOREGROUND } },
        { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: GREY, fontStyle: 'italic' } },
        {
            scope: ['comment.block.documentation', 'storage.type.class.jsdoc', 'entity.name.type.instance.jsdoc'],
            settings: { foreground: DOC, fontStyle: 'italic' },
        },
        { scope: ['variable.other.jsdoc'], settings: { foreground: GREY, fontStyle: 'italic' } },
        {
            scope: [
                'keyword',
                'storage',
                'storage.type',
                'storage.modifier',
                'keyword.operator',
                'constant.language.boolean',
                'variable.language.this',
                'variable.language.super',
                'meta.preprocessor',
                'punctuation.definition.heading',
            ],
            settings: { foreground: PINK },
        },
        { scope: ['markup.heading', 'entity.name.section'], settings: { foreground: PINK, fontStyle: 'bold' } },
        { scope: ['string', 'string.regexp', 'punctuation.definition.string'], settings: { foreground: YELLOW } },
        {
            scope: ['constant', 'constant.numeric', 'constant.language', 'constant.character.escape', 'constant.other.symbol'],
            settings: { foreground: PURPLE },
        },
        { scope: ['constant.language.boolean'], settings: { foreground: PINK } },
        {
            scope: [
                'entity.name.function',
                'support.function',
                'meta.definition.method entity.name.function',
                'entity.other.attribute-name',
                'entity.other.attribute-name.pseudo-class',
                'markup.inserted',
            ],
            settings: { foreground: GREEN },
        },
        // Zed's override paints calls in the foreground colour: only definitions are green
        {
            scope: ['meta.function-call entity.name.function', 'meta.function-call support.function'],
            settings: { foreground: FOREGROUND },
        },
        // After the calls: `new Pool()` is a call too, and Zed paints the constructor cyan
        {
            scope: [
                'new.expr entity.name.type',
                'new.expr entity.name.function',
                'new.expr meta.function-call entity.name.function',
                'entity.name.type.module',
                'entity.name.namespace',
                'entity.name.type.enum',
                'variable.other.enummember',
                'markup.underline.link',
                'string.other.link',
                'markup.inline.raw',
            ],
            settings: { foreground: CYAN },
        },
        { scope: ['variable.parameter'], settings: { foreground: ORANGE, fontStyle: 'italic' } },
        {
            scope: [
                'variable',
                'entity.name.type',
                'support.type',
                'support.class',
                'entity.name.type.class',
                'variable.other.property',
                'support.type.property-name',
                'meta.object-literal.key',
                'punctuation',
            ],
            settings: { foreground: FOREGROUND },
        },
        { scope: ['entity.name.tag'], settings: { foreground: '#d9d9fa' } },
        { scope: ['entity.name.tag.yaml'], settings: { foreground: FOREGROUND } },
        { scope: ['markup.deleted'], settings: { foreground: PINK } },
        { scope: ['markup.italic'], settings: { fontStyle: 'italic' } },
        { scope: ['markup.bold'], settings: { fontStyle: 'bold' } },
    ],
};

export default monokaiAlt;
