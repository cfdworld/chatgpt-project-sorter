
// ==UserScript==
// @name         ChatGPT 项目名称自动排序 v3
// @namespace    local.chatgpt.project.sort
// @version      3.0.0
// @description  自动识别项目公共容器并按名称排序
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @noframes
// ==/UserScript==

(() => {
    'use strict';

    const ROW =
        '[data-app-action-sidebar-project-row]';

    const WRAP =
        '[data-chatgpt-project-conversation-drop-target]';

    const KEY = 'project_sort_mode';

    const collator = new Intl.Collator(
        'zh-Hans-CN-u-co-pinyin',
        {
            numeric: true,
            sensitivity: 'base'
        }
    );

    let mode = GM_getValue(KEY, 'asc');
    let timer = null;
    let running = false;

    const modified = new Map();

    // 保存并修改 CSS 属性
    function setStyle(el, prop, value) {
        if (!modified.has(el)) {
            modified.set(el, new Map());
        }

        const styles = modified.get(el);

        if (!styles.has(prop)) {
            styles.set(prop, {
                value: el.style.getPropertyValue(prop),
                priority: el.style.getPropertyPriority(prop)
            });
        }

        if (el.style.getPropertyValue(prop) !== value) {
            el.style.setProperty(prop, value, 'important');
        }
    }

    // 恢复原始样式
    function restoreAll() {
        for (const [el, styles] of modified) {
            for (const [prop, old] of styles) {
                if (old.value) {
                    el.style.setProperty(
                        prop,
                        old.value,
                        old.priority
                    );
                } else {
                    el.style.removeProperty(prop);
                }
            }
        }

        modified.clear();
    }

    // 获取项目名称
    function getName(row) {
        return (
            row.querySelector('[data-marquee-content]')
                ?.textContent ||
            row.getAttribute(
                'data-app-action-sidebar-project-label'
            ) ||
            row.textContent ||
            ''
        ).trim();
    }

    // 统计容器中的项目数量
    function countProjects(el) {
        return el.querySelectorAll(ROW).length;
    }

    // 寻找真正的公共排序容器
    function findGroup(row) {
        let item = row.closest(WRAP);

        if (!item) return null;

        for (let depth = 0; depth < 15; depth++) {
            const parent = item.parentElement;

            if (!parent) return null;

            if (
                parent === document.body ||
                parent === document.documentElement ||
                parent.matches('main, nav, aside')
            ) {
                return null;
            }

            const children = [...parent.children];

            const projectItems = children.filter(
                child => countProjects(child) === 1
            );

            // 找到包含多个独立项目的公共父容器
            if (
                projectItems.length >= 2 &&
                projectItems.includes(item) &&
                countProjects(parent) === projectItems.length
            ) {
                return {
                    parent,
                    item
                };
            }

            // 只允许穿过包含单个项目的包装层
            if (countProjects(parent) !== 1) {
                return null;
            }

            item = parent;
        }

        return null;
    }

    // 检查列表布局是否允许安全排序
    function prepareLayout(parent, children) {
        const style = getComputedStyle(parent);
        const display = style.display;

        if (
            children.some(
                el => getComputedStyle(el).display === 'contents'
            )
        ) {
            return false;
        }

        if (display === 'block') {
            // 仅转换纯项目列表
            if (
                children.some(
                    el => countProjects(el) !== 1
                )
            ) {
                return false;
            }

            setStyle(parent, 'display', 'flex');
            setStyle(parent, 'flex-direction', 'column');

            return true;
        }

        if (display.includes('flex')) {
            return style.flexDirection === 'column';
        }

        if (display.includes('grid')) {
            return true;
        }

        return false;
    }

    // 主排序函数
    function sortProjects(debug = false) {
        if (running) return;

        running = true;

        const report = [];

        try {
            restoreAll();

            const rows = [
                ...document.querySelectorAll(ROW)
            ];

            const groups = new Map();

            let matched = 0;
            let sortedGroups = 0;
            let sortedProjects = 0;

            if (mode !== 'off') {

                for (const row of rows) {
                    const name = getName(row);
                    const group = findGroup(row);

                    if (!group || !name) continue;

                    matched++;

                    const { parent, item } = group;

                    if (!groups.has(parent)) {
                        groups.set(parent, new Map());
                    }

                    groups.get(parent).set(item, name);
                }

                for (const [parent, items] of groups) {
                    const children = [...parent.children];

                    const original = children.filter(
                        el => items.has(el)
                    );

                    const display =
                        getComputedStyle(parent).display;

                    if (original.length < 2) {
                        report.push({
                            projects: original.length,
                            display,
                            status: 'Too few projects'
                        });

                        continue;
                    }

                    // 不覆盖网页已有的排序属性
                    if (children.some(
                        el => Number(
                            getComputedStyle(el).order
                        ) !== 0
                    )) {
                        report.push({
                            projects: original.length,
                            display,
                            status: 'Existing CSS order'
                        });

                        continue;
                    }

                    if (!prepareLayout(parent, children)) {
                        report.push({
                            projects: original.length,
                            display,
                            status: 'Unsupported layout'
                        });

                        continue;
                    }

                    const sorted = [...original].sort(
                        (a, b) => {
                            const result = collator.compare(
                                items.get(a),
                                items.get(b)
                            );

                            return mode === 'desc'
                                ? -result
                                : result;
                        }
                    );

                    let index = 0;

                    // 保留非项目元素原有位置
                    children.forEach((el, position) => {
                        const target = items.has(el)
                            ? sorted[index++]
                            : el;

                        setStyle(
                            target,
                            'order',
                            String(position)
                        );
                    });

                    sortedGroups++;
                    sortedProjects += sorted.length;

                    report.push({
                        projects: sorted.length,
                        display,
                        status: 'Sorted',
                        first: items.get(sorted[0]),
                        last: items.get(
                            sorted[sorted.length - 1]
                        )
                    });
                }
            }

            if (debug) {
                console.info(
                    '[ChatGPT Project Sort v3]',
                    {
                        mode,
                        detected: rows.length,
                        matched,
                        sortedGroups,
                        sortedProjects
                    }
                );

                console.table(report);

                alert(
                    'ChatGPT 项目排序 v3.0\n\n' +
                    '识别项目行：' + rows.length + '\n' +
                    '匹配项目：' + matched + '\n' +
                    '候选排序组：' + groups.size + '\n' +
                    '成功排序组：' + sortedGroups + '\n' +
                    '成功排序项目：' + sortedProjects + '\n\n' +
                    '详细信息见控制台。'
                );
            }

        } catch (error) {
            console.error(
                '[Project Sort v3]',
                error
            );

            restoreAll();

        } finally {
            running = false;
        }
    }

    // 防抖
    function schedule() {
        clearTimeout(timer);

        timer = setTimeout(
            () => sortProjects(),
            350
        );
    }

    // 切换排序方式
    function setMode(value) {
        mode = value;
        GM_setValue(KEY, value);
        sortProjects();
    }

    GM_registerMenuCommand(
        '项目排序：升序 A → Z',
        () => setMode('asc')
    );

    GM_registerMenuCommand(
        '项目排序：降序 Z → A',
        () => setMode('desc')
    );

    GM_registerMenuCommand(
        '关闭排序并恢复默认',
        () => setMode('off')
    );

    GM_registerMenuCommand(
        '立即排序 / 诊断',
        () => sortProjects(true)
    );

    // 监听动态更新
    const observer = new MutationObserver(schedule);

    observer.observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: [
            'aria-expanded',
            'data-app-action-sidebar-project-label'
        ]
    });

    schedule();

})();
