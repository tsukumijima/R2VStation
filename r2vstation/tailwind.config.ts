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
                'app-deep': 'rgb(var(--background-deep) / <alpha-value>)',
                'app-dark': 'rgb(var(--background-dark) / <alpha-value>)',
                'app-surface': 'rgb(var(--background-surface) / <alpha-value>)',
                'app-normal': 'rgb(var(--background-normal) / <alpha-value>)',
                'app-light': 'rgb(var(--background-light) / <alpha-value>)',
                'app-light-hover': 'rgb(var(--background-light-hover) / <alpha-value>)',
                'app-white': 'rgb(var(--background-white) / <alpha-value>)',
                'app-white-blue': 'rgb(var(--background-white-blue) / <alpha-value>)',
                'app-primary-dark': 'rgb(var(--color-primary-dark) / <alpha-value>)',
                'app-primary': 'rgb(var(--color-primary) / <alpha-value>)',
                'app-primary-light': 'rgb(var(--color-primary-light) / <alpha-value>)',
                'app-primary-surface': 'rgb(var(--color-primary-surface) / <alpha-value>)',
                'app-highlight': 'rgb(var(--color-highlight) / <alpha-value>)',
                'app-success': 'rgb(var(--color-success) / <alpha-value>)',
                'app-success-light': 'rgb(var(--color-success-light) / <alpha-value>)',
                'app-warning': 'rgb(var(--color-warning) / <alpha-value>)',
                'app-warning-light': 'rgb(var(--color-warning-light) / <alpha-value>)',
                'app-danger': 'rgb(var(--color-danger) / <alpha-value>)',
                'app-danger-light': 'rgb(var(--color-danger-light) / <alpha-value>)',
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
                            50: '#240B12',
                            100: '#3D131E',
                            200: '#5C1C2E',
                            300: '#80263C',
                            400: '#A8364E',
                            500: '#C44D65',
                            600: '#DA7488',
                            700: '#E89CAB',
                            800: '#F3C5CE',
                            900: '#FAE4E8',
                            DEFAULT: '#A8364E',
                            foreground: '#F8F0EB',
                        },
                        default: {
                            50: '#171413',
                            100: '#211D1B',
                            200: '#2E2825',
                            300: '#3C3430',
                            400: '#524742',
                            500: '#70625B',
                            600: '#9A8C85',
                            700: '#CEC4BE',
                            800: '#E6DDD7',
                            900: '#F8F0EB',
                            // flat (bg-default/40) とホバーの背景が暗い地色に溶けないよう、400 の明るさにする
                            DEFAULT: '#524742',
                            foreground: '#F8F0EB',
                        },
                        background: {
                            DEFAULT: '#171413',
                        },
                        foreground: {
                            DEFAULT: '#F8F0EB',
                        },
                        content1: {
                            DEFAULT: '#211D1B',
                            foreground: '#F8F0EB',
                        },
                        content2: {
                            DEFAULT: '#2E2825',
                            foreground: '#F8F0EB',
                        },
                        content3: {
                            DEFAULT: '#3C3430',
                            foreground: '#F8F0EB',
                        },
                        content4: {
                            DEFAULT: '#4A403B',
                            foreground: '#F8F0EB',
                        },
                        divider: {
                            DEFAULT: '#3E3632',
                        },
                        focus: {
                            DEFAULT: '#A8364E',
                        },
                    },
                },
            },
        }),
    ],
} satisfies Config;
