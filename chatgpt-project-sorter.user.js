
// ==UserScript==
// @name         ChatGPT Project Sorter
// @name:zh-CN   ChatGPT 项目名称自动排序
// @namespace    local.chatgpt.project.sort
// @version      3.1.0
// @description  Sort ChatGPT projects by name with scroll stability protection.
// @description:zh-CN ChatGPT 项目自动排序，支持中文拼音、数字自然排序及滚动位置保护。
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @noframes
// @license      MIT
// ==/UserScript==

(() => {
    'use strict';

    // =========================================================
    // 1. Configuration
    // =========================================================

    const CONFIG = Object.freeze({
        VERSION: '3.1.0',

        ROW: '[data-app-action-sidebar-project-row]',

        WRAP: '[data-chatgpt-project-conversation-drop-target]',

        LABEL: 'data-app-action-sidebar-project-label',

        ID: 'data-app-action-sidebar-project-id',

        STORAGE_KEY: 'project_sort_mode',

        DEBOUNCE: 350,

        SCROLL_IDLE: 800,

        MAX_DEPTH: 20
    });

    const collator = new Intl.Collator(
        'zh-Hans-CN-u-co-pinyin',
        {
            numeric: true,
            sensitivity: 'base'
        }
    );

    let mode = GM_getValue(
        CONFIG.STORAGE_KEY,
        'asc'
    );

    if (!['asc', 'desc', 'off'].includes(mode)) {
        mode = 'asc';
    }

    let timer = null;
    let running = false;
    let lastScrollTime = -Infinity;

    let lastSignature = null;
    let lastReport = null;

    let sortCount = 0;
    let skipCount = 0;
    let styleWriteCount = 0;

    // 保存被脚本修改的原始样式
    const modified = new Map();

    // 为 DOM 元素分配稳定的本地编号
    const elementIds = new WeakMap();

    let nextElementId = 1;

    // =========================================================
    // 2. DOM utilities
    // =========================================================

    function getElementId(el) {
        if (!elementIds.has(el)) {
            elementIds.set(el, nextElementId++);
        }

        return elementIds.get(el);
    }

    function getProjectName(row) {
        return (
            row.querySelector('[data-marquee-content]')
                ?.textContent ||
            row.getAttribute(CONFIG.LABEL) ||
            row.textContent ||
            ''
        ).trim();
    }

    function getProjectId(row) {
        return (
            row.getAttribute(CONFIG.ID) ||
            String(getElementId(row))
        );
    }

    function countProjects(el) {
        return el.querySelectorAll(CONFIG.ROW).length +
            Number(el.matches(CONFIG.ROW));
    }

    // =========================================================
    // 3. Incremental CSS management
    // =========================================================

    function setStyle(el, prop, value) {
        value = String(value);

        const currentValue =
            el.style.getPropertyValue(prop);

        const currentPriority =
            el.style.getPropertyPriority(prop);

        // 样式没有变化时，不进行任何写入
        if (
            currentValue === value &&
            currentPriority === 'important'
        ) {
            return false;
        }

        if (!modified.has(el)) {
            modified.set(el, new Map());
        }

        const styles = modified.get(el);

        // 只在首次修改时保存原始样式
        if (!styles.has(prop)) {
            styles.set(prop, {
                value: currentValue,
                priority: currentPriority
            });
        }

        el.style.setProperty(
            prop,
            value,
            'important'
        );

        styleWriteCount++;

        return true;
    }

    function restoreStyle(el, prop) {
        const styles = modified.get(el);

        if (!styles || !styles.has(prop)) {
            return;
        }

        const old = styles.get(prop);

        if (old.value) {
            el.style.setProperty(
                prop,
                old.value,
                old.priority
            );
        } else {
            el.style.removeProperty(prop);
        }

        styles.delete(prop);

        if (styles.size === 0) {
            modified.delete(el);
        }

        styleWriteCount++;
    }

    function restoreAll() {
        for (const [el, styles] of [...modified]) {
            for (const prop of [...styles.keys()]) {
                restoreStyle(el, prop);
            }
        }

        lastSignature = null;
    }

    // 获取脚本修改前的 order
    function getOriginalOrder(el) {
        const saved = modified.get(el)?.get('order');

        if (saved) {
            return Number(saved.value || 0);
        }

        return Number(
            getComputedStyle(el).order || 0
        );
    }

    // 清理不再参与排序的元素和属性
    function cleanupStyles(desired) {
        for (const [el, styles] of [...modified]) {
            const wanted = desired.get(el);

            for (const prop of [...styles.keys()]) {
                if (
                    !el.isConnected ||
                    !wanted ||
                    !wanted.has(prop)
                ) {
                    restoreStyle(el, prop);
                }
            }
        }
    }

    function wantStyle(desired, el, prop, value) {
        if (!desired.has(el)) {
            desired.set(el, new Map());
        }

        desired.get(el).set(
            prop,
            String(value)
        );
    }

    // =========================================================
    // 4. Project group detection
    // =========================================================

    function findGroup(row) {
        let item = row.closest(CONFIG.WRAP);

        if (!item) return null;

        for (
            let depth = 0;
            depth < CONFIG.MAX_DEPTH;
            depth++
        ) {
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

            if (countProjects(parent) !== 1) {
                return null;
            }

            item = parent;
        }

        return null;
    }

    function collectProjects() {
        const rows = [
            ...document.querySelectorAll(CONFIG.ROW)
        ];

        const groups = new Map();

        let matched = 0;

        for (const row of rows) {
            const name = getProjectName(row);

            if (!name) continue;

            const group = findGroup(row);

            if (!group) continue;

            const { parent, item } = group;

            if (!groups.has(parent)) {
                groups.set(parent, new Map());
            }

            groups.get(parent).set(item, {
                id: getProjectId(row),
                name
            });

            matched++;
        }

        return {
            rows,
            groups,
            matched
        };
    }

    // =========================================================
    // 5. Project state signature
    // =========================================================

    function buildSignature(groups) {
        const result = [mode];

        for (const [parent, items] of groups) {
            const children = [...parent.children];

            result.push([
                getElementId(parent),

                getComputedStyle(parent).display,

                children.map(el => {
                    const project = items.get(el);

                    return [
                        getElementId(el),
                        getComputedStyle(el).display,
                        project?.id || '',
                        project?.name || ''
                    ];
                })
            ]);
        }

        return JSON.stringify(result);
    }

    // 确认已应用的样式没有被 React 覆盖
    function stylesIntact() {
        for (const [el, styles] of modified) {
            if (!el.isConnected) {
                return false;
            }

            for (const prop of styles.keys()) {
                if (
                    el.style.getPropertyPriority(prop) !==
                    'important'
                ) {
                    return false;
                }
            }
        }

        return true;
    }

    // =========================================================
    // 6. Scroll protection
    // =========================================================

    function isScrolling() {
        return (
            performance.now() - lastScrollTime <
            CONFIG.SCROLL_IDLE
        );
    }

    function findScrollContainers(el) {
        const result = new Set();

        let node = el;

        while (
            node &&
            node !== document.documentElement
        ) {
            const style = getComputedStyle(node);

            const scrollable =
                /auto|scroll|overlay/.test(
                    style.overflowY
                );

            if (scrollable) {
                result.add(node);
            }

            node = node.parentElement;
        }

        return result;
    }

    function captureScrollPositions(groups) {
        const containers = new Set();

        for (const parent of groups.keys()) {
            for (
                const el of findScrollContainers(parent)
            ) {
                containers.add(el);
            }
        }

        return [...containers].map(el => ({
            el,
            top: el.scrollTop,
            left: el.scrollLeft
        }));
    }

    function restoreScrollPositions(positions) {
        for (const position of positions) {
            const { el, top, left } = position;

            if (!el.isConnected) continue;

            const maxTop = Math.max(
                0,
                el.scrollHeight - el.clientHeight
            );

            const targetTop = Math.min(
                top,
                maxTop
            );

            // 只有滚动位置确实发生变化时才恢复
            if (
                Math.abs(el.scrollTop - targetTop) > 1
            ) {
                el.scrollTop = targetTop;
            }

            if (
                Math.abs(el.scrollLeft - left) > 1
            ) {
                el.scrollLeft = left;
            }
        }
    }

    function onUserScroll(event) {
        const target = event.target;

        if (!(target instanceof Element)) {
            return;
        }

        // 仅记录与项目列表有关的滚动
        if (
            target.matches(CONFIG.WRAP) ||
            target.closest(CONFIG.WRAP) ||
            target.querySelector(CONFIG.ROW)
        ) {
            lastScrollTime = performance.now();
        }
    }

    document.addEventListener(
        'scroll',
        onUserScroll,
        {
            capture: true,
            passive: true
        }
    );

    document.addEventListener(
        'wheel',
        onUserScroll,
        {
            capture: true,
            passive: true
        }
    );

    document.addEventListener(
        'touchmove',
        onUserScroll,
        {
            capture: true,
            passive: true
        }
    );

    // =========================================================
    // 7. Layout preparation
    // =========================================================

    function prepareLayout(
        parent,
        children,
        desired
    ) {
        const style = getComputedStyle(parent);

        const savedDisplay =
            modified.get(parent)?.get('display');

        const convertedByScript =
            Boolean(savedDisplay);

        const display = convertedByScript
            ? savedDisplay.value || 'block'
            : style.display;

        // display: contents 元素不能直接使用 order
        if (
            children.some(
                el =>
                    getComputedStyle(el).display ===
                    'contents'
            )
        ) {
            return false;
        }

        if (display === 'block') {
            // 只转换纯项目列表，避免影响其他侧边栏内容
            if (
                children.some(
                    el => countProjects(el) !== 1
                )
            ) {
                return false;
            }

            wantStyle(
                desired,
                parent,
                'display',
                'flex'
            );

            wantStyle(
                desired,
                parent,
                'flex-direction',
                'column'
            );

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

    // =========================================================
    // 8. Incremental sorting engine
    // =========================================================

    function sortProjects(
        debug = false,
        force = false
    ) {
        if (running) return;

        if (mode === 'off') {
            restoreAll();
            return;
        }

        // 用户滚动时暂停自动排序
        if (!force && isScrolling()) {
            schedule();
            return;
        }

        running = true;

        try {
            const {
                rows,
                groups,
                matched
            } = collectProjects();

            const signature =
                buildSignature(groups);

            // 项目结构和名称均未变化时直接跳过
            if (
                !force &&
                signature === lastSignature &&
                stylesIntact()
            ) {
                skipCount++;
                return;
            }

            const desired = new Map();

            const report = [];

            let sortedGroups = 0;
            let sortedProjects = 0;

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

                // 不覆盖网页原有的自定义 order
                if (
                    children.some(
                        el => getOriginalOrder(el) !== 0
                    )
                ) {
                    report.push({
                        projects: original.length,
                        display,
                        status: 'Existing CSS order'
                    });

                    continue;
                }

                if (
                    !prepareLayout(
                        parent,
                        children,
                        desired
                    )
                ) {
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
                            items.get(a).name,
                            items.get(b).name
                        );

                        return mode === 'desc'
                            ? -result
                            : result;
                    }
                );

                let index = 0;

                // 保持非项目元素原有位置
                children.forEach((el, position) => {
                    const target = items.has(el)
                        ? sorted[index++]
                        : el;

                    wantStyle(
                        desired,
                        target,
                        'order',
                        position
                    );
                });

                // 减少排序导致的浏览器滚动锚定跳变
                wantStyle(
                    desired,
                    parent,
                    'overflow-anchor',
                    'none'
                );

                sortedGroups++;
                sortedProjects += sorted.length;

                report.push({
                    projects: sorted.length,
                    display,
                    status: 'Sorted',
                    first: items.get(sorted[0]).name,
                    last: items.get(
                        sorted[sorted.length - 1]
                    ).name
                });
            }

            // 保存实际滚动容器的位置
            const positions =
                captureScrollPositions(groups);

            const writesBefore = styleWriteCount;

            // 清理失效的 CSS 属性
            cleanupStyles(desired);

            // 增量应用 CSS，仅写入变化的属性
            for (const [el, styles] of desired) {
                for (const [prop, value] of styles) {
                    setStyle(el, prop, value);
                }
            }

            const writes =
                styleWriteCount - writesBefore;

            // 只有实际修改布局时才检查滚动位置
            if (writes > 0) {
                restoreScrollPositions(positions);
                sortCount++;
            } else {
                skipCount++;
            }

            // 使用修改后的布局生成缓存签名
            lastSignature =
                buildSignature(groups);

            lastReport = {
                version: CONFIG.VERSION,
                mode,
                detected: rows.length,
                matched,
                candidateGroups: groups.size,
                sortedGroups,
                sortedProjects,
                currentWrites: writes,
                totalWrites: styleWriteCount,
                sortCount,
                skipCount,
                report
            };

            if (debug) {
                showDiagnostics();
            }

        } catch (error) {
            console.error(
                '[ChatGPT Project Sorter]',
                error
            );

            lastSignature = null;

        } finally {
            running = false;
        }
    }

    // =========================================================
    // 9. Debounced scheduling
    // =========================================================

    function schedule() {
        clearTimeout(timer);

        if (mode === 'off') return;

        timer = setTimeout(() => {
            timer = null;

            if (isScrolling()) {
                schedule();
                return;
            }

            sortProjects();

        }, CONFIG.DEBOUNCE);
    }

    // =========================================================
    // 10. Filter relevant DOM mutations
    // =========================================================

    function containsProject(node) {
        if (!(node instanceof Element)) {
            return false;
        }

        return (
            node.matches(CONFIG.ROW) ||
            node.matches(CONFIG.WRAP) ||
            Boolean(node.querySelector(CONFIG.ROW))
        );
    }

    function isRelevantMutation(mutation) {
        const target = mutation.target;

        if (mutation.type === 'characterData') {
            return Boolean(
                target.parentElement
                    ?.closest(CONFIG.ROW)
            );
        }

        if (mutation.type === 'attributes') {
            return (
                target.matches(CONFIG.ROW) ||
                Boolean(
                    target.closest(CONFIG.ROW)
                )
            );
        }

        if (mutation.type === 'childList') {
            // 项目名称或项目行内部更新
            if (
                target instanceof Element &&
                target.closest(CONFIG.ROW)
            ) {
                return true;
            }

            // 新建、删除、替换项目
            for (const node of mutation.addedNodes) {
                if (containsProject(node)) {
                    return true;
                }
            }

            for (const node of mutation.removedNodes) {
                if (containsProject(node)) {
                    return true;
                }
            }
        }

        return false;
    }

    const observer = new MutationObserver(
        mutations => {
            if (mode === 'off') return;

            if (
                mutations.some(isRelevantMutation)
            ) {
                schedule();
            }
        }
    );

    // =========================================================
    // 11. Diagnostics
    // =========================================================

    function showDiagnostics() {
        if (!lastReport) {
            alert(
                'ChatGPT Project Sorter\n\n' +
                '暂无排序诊断数据。'
            );

            return;
        }

        const r = lastReport;

        console.info(
            '[ChatGPT Project Sorter]',
            r
        );

        console.table(r.report);

        alert(
            'ChatGPT Project Sorter v' +
            CONFIG.VERSION + '\n\n' +

            '排序模式：' + r.mode + '\n' +

            '识别项目行：' + r.detected + '\n' +

            '匹配项目：' + r.matched + '\n' +

            '候选排序组：' +
            r.candidateGroups + '\n' +

            '成功排序组：' +
            r.sortedGroups + '\n' +

            '成功排序项目：' +
            r.sortedProjects + '\n\n' +

            '本次 CSS 写入：' +
            r.currentWrites + '\n' +

            '累计 CSS 写入：' +
            r.totalWrites + '\n' +

            '实际布局更新次数：' +
            r.sortCount + '\n' +

            '跳过重复排序次数：' +
            r.skipCount + '\n\n' +

            '详细信息见控制台。'
        );
    }

    // =========================================================
    // 12. Tampermonkey menu
    // =========================================================

    function setMode(value) {
        mode = value;

        GM_setValue(
            CONFIG.STORAGE_KEY,
            value
        );

        clearTimeout(timer);

        lastSignature = null;

        if (mode === 'off') {
            restoreAll();
        } else {
            sortProjects(false, true);
        }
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
        () => {
            if (mode === 'off') {
                alert('当前排序功能已关闭。');
                return;
            }

            sortProjects(true, true);
        }
    );

    GM_registerMenuCommand(
        '清除缓存并重新排序',
        () => {
            lastSignature = null;
            sortProjects(true, true);
        }
    );

    // =========================================================
    // 13. Initialization
    // =========================================================

    observer.observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,

        // 不监听 style 和 class，避免无关变化
        // 以及脚本自身修改触发循环排序
        attributeFilter: [
            CONFIG.LABEL,
            CONFIG.ID,
            'aria-expanded'
        ]
    });

    console.info(
        '[ChatGPT Project Sorter]',
        'v' + CONFIG.VERSION,
        'initialized',
        'mode:', mode
    );

    schedule();

})();
