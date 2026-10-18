import { heroui } from '@heroui/react';
import plugin from 'tailwindcss/plugin';

import type { Config } from 'tailwindcss';


export default {
    content: [
        './app/**/*.{js,jsx,ts,tsx}',
        './node_modules/@heroui/theme/dist/**/*.{js,ts,jsx,tsx}',
    ],
    theme: {
        extend: {
            colors: {
                // addUtilities の単色指定では / 不透明度が効かないため、theme 側で <alpha-value> を噛ませる
                'app-dark': 'rgb(var(--background-dark) / <alpha-value>)',
                'app-normal': 'rgb(var(--background-normal) / <alpha-value>)',
                'app-light': 'rgb(var(--background-light) / <alpha-value>)',
                'app-light-hover': 'rgb(var(--background-light-hover) / <alpha-value>)',
                'app-white': 'rgb(var(--background-white) / <alpha-value>)',
                'app-white-blue': 'rgb(var(--background-white-blue) / <alpha-value>)',
                'app-primary-dark': 'rgb(var(--color-primary-dark) / <alpha-value>)',
                'app-primary': 'rgb(var(--color-primary) / <alpha-value>)',
                'app-primary-light': 'rgb(var(--color-primary-light) / <alpha-value>)',
                'app-highlight': 'rgb(var(--color-highlight) / <alpha-value>)',
            },
            fontFamily: {
                sans: ['LINE Seed JP', 'Twemoji', 'sans-serif'],
            },
            fontSize: {
                xs: ['0.75rem', { lineHeight: '1.6' }],
                sm: ['0.875rem', { lineHeight: '1.6' }],
            },
            boxShadow: {
                card: '0px 1px 4px rgba(0, 0, 0, 0.25)',
            },
        },
    },
    darkMode: 'class',
    plugins: [
        plugin(function({ addUtilities }) {
            addUtilities({
                '.text-app-normal': { 'color': 'rgb(var(--text-normal))' },
                '.text-app-light': { 'color': 'rgb(var(--text-light))' },
                '.text-app-placeholder': { 'color': 'rgb(var(--text-placeholder))' },
                '.border-app': { 'border-color': 'rgb(var(--color-border))' },
                '.border-app-light': { 'border-color': 'rgb(var(--color-border-light))' },
                // 暗い背景の上でも輪郭がはっきり分かる枠線 (チェックボックスなど、見落とすと操作できない要素に使う)
                '.border-app-strong': { 'border-color': 'rgb(var(--text-placeholder))' },
                '.text-app-primary-dark': { 'color': 'rgb(var(--color-primary-dark))' },
                '.text-app-primary': { 'color': 'rgb(var(--color-primary))' },
                '.text-app-primary-light': { 'color': 'rgb(var(--color-primary-light))' },
                '.border-app-primary-dark': { 'border-color': 'rgb(var(--color-primary-dark))' },
                '.border-app-primary': { 'border-color': 'rgb(var(--color-primary))' },
                '.border-app-primary-light': { 'border-color': 'rgb(var(--color-primary-light))' },
                '.text-app-highlight': { 'color': 'rgb(var(--color-highlight))' },
                '.border-app-highlight': { 'border-color': 'rgb(var(--color-highlight))' },
            });
        }),
        heroui({
            defaultTheme: 'dark',
            defaultExtendTheme: 'dark',
            layout: {
                radius: {
                    small: '6px',
                    medium: '8px',
                    large: '12px',
                },
            },
            themes: {
                dark: {
                    colors: {
                        primary: {
                            DEFAULT: '#41A2EC',
                            foreground: '#FBEEEA',
                        },
                        default: {
                            DEFAULT: '#2A2E33',
                            foreground: '#FBEEEA',
                        },
                        background: {
                            DEFAULT: '#2A2E33',
                        },
                    },
                },
            },
        }),
    ],
} satisfies Config;
