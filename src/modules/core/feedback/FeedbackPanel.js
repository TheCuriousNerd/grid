// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
function element(tag, className = '', text = '') {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}

function field(labelText, control, hintText = '') {
    const wrapper = element('label', 'grid-feedback__field');
    const label = element('span', 'grid-feedback__label', labelText);
    wrapper.append(label, control);
    if (hintText) wrapper.append(element('span', 'grid-feedback__hint', hintText));
    return wrapper;
}

function textarea(name, placeholder, rows) {
    const control = document.createElement('textarea');
    control.name = name;
    control.placeholder = placeholder;
    control.rows = rows;
    return control;
}

function setNotice(notice, text, tone = 'neutral') {
    notice.replaceChildren();
    notice.textContent = text;
    notice.dataset.tone = tone;
}

const FEEDBACK_TYPES = new Set(['bug', 'idea', 'feedback']);

function restoredText(value, maxLength) {
    return typeof value === 'string' ? value.slice(0, maxLength) : '';
}

export function createFeedbackPanel(manager, initialState = null) {
    const controller = new AbortController();
    const root = element('div', 'grid-feedback');
    const intro = element(
        'p',
        'grid-feedback__intro',
        'Tell us what went wrong or what would make Grid better. Your report becomes a GitHub issue.'
    );

    const notice = element('div', 'grid-feedback__notice');
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-live', 'polite');
    setNotice(notice, 'Checking feedback service…');

    const form = element('form', 'grid-feedback__form');
    const typeSelect = document.createElement('select');
    typeSelect.name = 'type';
    for (const [value, label] of [
        ['bug', 'Bug'],
        ['idea', 'Feature idea'],
        ['feedback', 'General feedback']
    ]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        typeSelect.appendChild(option);
    }

    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.name = 'title';
    titleInput.required = true;
    titleInput.maxLength = 160;
    titleInput.placeholder = 'A short, specific summary';
    titleInput.autocomplete = 'off';

    const descriptionInput = textarea(
        'description',
        'What happened? What were you trying to do?',
        6
    );
    descriptionInput.required = true;
    descriptionInput.maxLength = 12_000;

    const stepsInput = textarea(
        'steps',
        '1. Open…\n2. Click…\n3. See…',
        4
    );
    stepsInput.maxLength = 6_000;
    const stepsField = field(
        'Steps to reproduce',
        stepsInput,
        'Optional, but especially useful for bugs.'
    );

    const expectedInput = textarea(
        'expected',
        'What did you expect to happen?',
        3
    );
    expectedInput.maxLength = 6_000;
    const expectedField = field('Expected behavior', expectedInput, 'Optional.');

    const systemRow = element('label', 'grid-feedback__system');
    const systemCheckbox = document.createElement('input');
    systemCheckbox.type = 'checkbox';
    systemCheckbox.name = 'includeSystemInfo';
    systemCheckbox.checked = true;
    const systemCopy = element('span');
    systemCopy.append(
        element('strong', '', 'Include system information'),
        element(
            'small',
            '',
            ' Grid version, runtime, platform, language, viewport, and browser user agent. No profile identity or world data.'
        )
    );
    systemRow.append(systemCheckbox, systemCopy);

    const privacy = element(
        'p',
        'grid-feedback__privacy',
        'Draft text stays in this window until you submit it. Attachments and screenshots are not sent.'
    );

    typeSelect.value = FEEDBACK_TYPES.has(initialState?.type)
        ? initialState.type
        : 'bug';
    titleInput.value = restoredText(initialState?.title, titleInput.maxLength);
    descriptionInput.value = restoredText(
        initialState?.description,
        descriptionInput.maxLength
    );
    stepsInput.value = restoredText(initialState?.steps, stepsInput.maxLength);
    expectedInput.value = restoredText(initialState?.expected, expectedInput.maxLength);
    systemCheckbox.checked = initialState?.includeSystemInfo !== false;

    const actions = element('div', 'grid-feedback__actions');
    const repositoryButton = element('button', 'grid-feedback__button', 'Open repository');
    repositoryButton.type = 'button';
    const submitButton = element(
        'button',
        'grid-feedback__button grid-feedback__button--primary',
        'Send feedback'
    );
    submitButton.type = 'submit';
    submitButton.disabled = true;
    actions.append(repositoryButton, submitButton);

    form.append(
        field('Feedback type', typeSelect),
        field('Title', titleInput),
        field('Description', descriptionInput),
        stepsField,
        expectedField,
        systemRow,
        privacy,
        actions
    );
    root.append(intro, notice, form);

    let repositoryUrl = null;
    let sending = false;
    const syncType = () => {
        const bug = typeSelect.value === 'bug';
        stepsField.hidden = !bug;
        expectedField.hidden = !bug;
    };
    typeSelect.addEventListener('change', syncType);
    syncType();

    repositoryButton.addEventListener('click', async () => {
        const opened = await manager.openRepository(repositoryUrl);
        if (!controller.signal.aborted && !opened) {
            setNotice(
                notice,
                'Could not determine or open this build’s feedback repository.',
                'warning'
            );
        }
    });

    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (sending || submitButton.disabled) return;
        sending = true;
        submitButton.disabled = true;
        submitButton.textContent = 'Sending…';
        setNotice(notice, 'Creating a GitHub issue…', 'neutral');
        try {
            const result = await manager.submit({
                type: typeSelect.value,
                title: titleInput.value,
                description: descriptionInput.value,
                steps: typeSelect.value === 'bug' ? stepsInput.value : '',
                expected: typeSelect.value === 'bug' ? expectedInput.value : '',
                includeSystemInfo: systemCheckbox.checked
            }, { signal: controller.signal });
            if (controller.signal.aborted) return;
            setNotice(
                notice,
                result?.number
                    ? `Thanks — GitHub issue #${result.number} was created.`
                    : 'Thanks — your feedback was sent.',
                'success'
            );
            if (result?.url) {
                const openIssue = element(
                    'button',
                    'grid-feedback__notice-action',
                    'Open issue'
                );
                openIssue.type = 'button';
                openIssue.addEventListener('click', () => {
                    void manager.openRepository(result.url);
                });
                notice.appendChild(openIssue);
            }
            form.reset();
            typeSelect.value = 'bug';
            systemCheckbox.checked = true;
            syncType();
        } catch (error) {
            if (!controller.signal.aborted) {
                setNotice(
                    notice,
                    error?.message || 'Could not send feedback. Please try again.',
                    'danger'
                );
            }
        } finally {
            sending = false;
            submitButton.textContent = 'Send feedback';
            submitButton.disabled = false;
        }
    });

    void manager.getStatus({ signal: controller.signal, refresh: true })
        .then((status) => {
            if (controller.signal.aborted) return;
            repositoryUrl = status?.repositoryUrl || null;
            const limits = status?.limits || {};
            if (Number.isSafeInteger(limits.title)) titleInput.maxLength = limits.title;
            if (Number.isSafeInteger(limits.description)) {
                descriptionInput.maxLength = limits.description;
            }
            if (Number.isSafeInteger(limits.steps)) stepsInput.maxLength = limits.steps;
            if (Number.isSafeInteger(limits.expected)) expectedInput.maxLength = limits.expected;

            if (status?.enabled) {
                setNotice(notice, 'Ready to send feedback.', 'success');
                submitButton.disabled = false;
            } else {
                setNotice(
                    notice,
                    'Issue submission is not configured in this build yet. ' +
                    'You can still open the repository if your GitHub account has access.',
                    'warning'
                );
            }
        })
        .catch((error) => {
            if (controller.signal.aborted) return;
            setNotice(
                notice,
                error?.message || 'Could not reach the feedback service.',
                'danger'
            );
        });

    root.captureState = () => ({
        type: typeSelect.value,
        title: titleInput.value,
        description: descriptionInput.value,
        steps: stepsInput.value,
        expected: expectedInput.value,
        includeSystemInfo: systemCheckbox.checked
    });
    root.dispose = () => controller.abort();
    return root;
}
