// The shared views replace their immediate children on navigation. Rebuild the
// native pickers only then, never while typing, streaming or moving the graph.
export function installPickers(root, groups, arrange) {
  const { MutationObserver } = root.ownerDocument.defaultView;
  let restore;
  function render() {
    arrange?.(root);
    for (const { selector, label, destinations, commands } of groups) {
      const group = root.querySelector(selector);
      if (!group || group.querySelector('select')) continue;
      const choices = [...group.querySelectorAll(commands ?? ':scope > button')];
      const links = destinations ? [...root.querySelectorAll(destinations)] : [];
      if (!choices.length && !links.length) continue;
      const picker = document.createElement('select');
      picker.className = 'mobile-picker';
      picker.setAttribute('aria-label', label);
      // A destination is a command. Even from an older journal entry, the user
      // must be able to pick "today" again.
      const selected = () =>
        commands ? undefined : choices.find((b) => b.matches('[aria-pressed="true"], .on'));
      const buttons = [];
      function add(parent, button) {
        const item = document.createElement('option');
        item.textContent = button.textContent.trim();
        item.disabled = button.disabled;
        item.value = button.dataset.writingTab ?? button.dataset.a;
        parent.append(item);
        buttons.push(button);
      }
      if (!selected()) {
        const placeholder = document.createElement('option');
        placeholder.textContent = label;
        placeholder.value = '';
        placeholder.disabled = true;
        picker.append(placeholder);
        buttons.push(null);
      }
      for (const button of choices) add(picker, button);
      if (links.length) {
        const navigation = document.createElement('optgroup');
        navigation.label = '前往';
        for (const button of links) add(navigation, button);
        picker.append(navigation);
      }
      const sync = () => {
        picker.selectedIndex = Math.max(0, buttons.indexOf(selected()));
      };
      sync();
      picker.onchange = () => {
        const button = buttons[picker.selectedIndex];
        if (!button || button.disabled) return;
        button.click();
        // Pane changes and opening today's draft can leave this header intact.
        if (picker.isConnected) sync();
        else restore = selector;
      };
      group.prepend(picker);
      for (const button of choices) button.hidden = true;
      if (restore === selector) picker.focus({ preventScroll: true });
    }
    restore = undefined;
  }
  const observer = new MutationObserver(render);
  observer.observe(root, { childList: true });
  render();
  return () => observer.disconnect();
}
