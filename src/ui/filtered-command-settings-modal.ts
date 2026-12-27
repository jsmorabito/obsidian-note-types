import { App, Modal, Setting } from 'obsidian';
import type { FilteredFileCommandsPlugin } from '../main.ts';

export class FilteredCommandSettingsModal extends Modal {
  private plugin: FilteredFileCommandsPlugin;
  private index: number;
  private onDismiss: (() => void) | undefined;

  constructor(app: App, plugin: FilteredFileCommandsPlugin, index: number, onDismiss?: () => void) {
    super(app);
    this.plugin    = plugin;
    this.index     = index;
    this.onDismiss = onDismiss;
  }

  onOpen(): void { this._render(); }

  private _render(): void {
    const { contentEl } = this;
    contentEl.empty();

    const cmd = this.plugin.settings.commands[this.index];
    if (!cmd) { contentEl.createEl('p', { text: 'Command not found.' }); return; }

    this.setTitle(cmd.name || 'Command settings');

    new Setting(contentEl).setName('Command name').setDesc('Shown in the command palette and hotkey settings.')
      .addText((text) => text.setPlaceholder('E.g. Show active projects').setValue(cmd.name)
        .onChange(async (value) => {
          cmd.name = value;
          await this.plugin.saveSettings();
          const ref = this.plugin.commandRefs[cmd.id];
          if (ref) ref.name = value;
          this.setTitle(value || 'Command settings');
        })
      );

    new Setting(contentEl).setName('Filter match mode').setDesc('Should a file match all filters (and) or at least one filter (or)?')
      .addDropdown((dd) => dd.addOption('all', 'Match all filters (and)').addOption('any', 'Match any filter (or)')
        .setValue(cmd.matchMode)
        .onChange(async (value) => { cmd.matchMode = value as 'all' | 'any'; await this.plugin.saveSettings(); })
      );

    new Setting(contentEl).setName('File types').setDesc('Comma-separated extensions, such as md and canvas. Leave blank for Markdown only.')
      .addText((text) => text.setPlaceholder('Example: md, canvas').setValue(cmd.fileTypes || '')
        .onChange(async (value) => { cmd.fileTypes = value; await this.plugin.saveSettings(); })
      );

    const filtersSection = contentEl.createDiv();
    new Setting(filtersSection).setName('Frontmatter filters').setHeading();
    if (cmd.filters.length === 0) {
      filtersSection.createEl('p', { text: 'No filters — all files of the specified type(s) will be shown.', cls: 'setting-item-description' });
    }
    for (let fi = 0; fi < cmd.filters.length; fi++) this._renderFilter(filtersSection, fi);
    new Setting(filtersSection).addButton((btn) =>
      btn.setButtonText('＋ add filter').onClick(async () => {
        cmd.filters.push({ key: '', operator: 'equals', value: '' });
        await this.plugin.saveSettings();
        this._render();
      })
    );
  }

  private _renderFilter(container: HTMLElement, filterIndex: number): void {
    const cmd    = this.plugin.settings.commands[this.index];
    const filter = cmd.filters[filterIndex];
    const row    = new Setting(container);

    row.addText((text) => {
      text.setPlaceholder('Property key').setValue(filter.key);
      text.inputEl.addEventListener('change', () => { filter.key = text.getValue().trim(); void this.plugin.saveSettings(); });
    });

    row.addDropdown((dropdown) => {
      dropdown.addOptions({ equals: '=', not_equals: '≠', contains: 'contains', exists: 'exists' })
        .setValue(filter.operator)
        .onChange((value) => {
          filter.operator = value as typeof filter.operator;
          void this.plugin.saveSettings();
          this._render();
        });
    });

    if (filter.operator !== 'exists') {
      row.addText((text) => {
        text.setPlaceholder('Value').setValue(filter.value);
        text.inputEl.addEventListener('change', () => { filter.value = text.getValue(); void this.plugin.saveSettings(); });
      });
    }

    row.addExtraButton((button) => button.setIcon('x').setTooltip('Remove filter').onClick(async () => {
      cmd.filters.splice(filterIndex, 1);
      await this.plugin.saveSettings();
      this._render();
    }));
  }

  onClose(): void {
    this.contentEl.empty();
    if (this.onDismiss) this.onDismiss();
  }
}
