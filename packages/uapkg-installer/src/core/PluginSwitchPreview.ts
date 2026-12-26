import type { PluginSwitchEffect } from '#installer/core/LocalPluginLinks.ts';

export function switchRequiresForce(effects: readonly PluginSwitchEffect[]): boolean {
  return effects.some(
    (effect) => effect.action !== 'remove-link' && !(effect.action === 'preserve' && effect.automatic),
  );
}

export function describeSwitchEffects(name: string, effects: readonly PluginSwitchEffect[]): string[] {
  const lines: string[] = [];
  for (const effect of effects) {
    if (effect.action === 'preserve') {
      lines.push(`Would keep ${effect.packageName ?? 'the files'} from "${effect.path}" at "${effect.destination}".`);
    } else if (effect.action === 'remove-link') {
      lines.push(`Would remove the link at "${effect.path}". The folder "${effect.source}" keeps its contents.`);
    } else {
      lines.push(
        effect.action === 'discard-copy'
          ? `Would discard the copy of ${name} at "${effect.path}", including its contents.`
          : `Would discard these changes in "${effect.path}":`,
      );
      for (const path of effect.files.slice(0, 12)) lines.push('  ' + path);
      if (effect.files.length > 12)
        lines.push(`  ... and ${effect.files.length - 12} more. Add --json to list every file.`);
      if (effect.action === 'discard-edits' && effect.saveCommand)
        lines.push(`To save the plugin edits first, run ${effect.saveCommand}.`);
    }
  }
  return lines;
}
