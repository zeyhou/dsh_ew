import { existsSync } from 'node:fs'
import { join } from 'node:path'

const requiredSkillFiles = [
  'fpga-online-upgrade/SKILL.md',
  'fpga-online-upgrade/reference/ax7103-profile.json',
  'fpga-online-upgrade/reference/ax7103.md',
  'fpga-online-upgrade/reference/flow.md',
  'fpga-online-upgrade/reference/protocol.md',
  'fpga-online-upgrade/script/actions/build.tcl',
  'fpga-online-upgrade/script/actions/program.tcl',
  'fpga-online-upgrade/script/actions/upgrade.tcl',
  'fpga-online-upgrade/script/actions/image_probe.py',
  'fpga-online-upgrade/template/run_flow.tcl',
  'gf/SKILL.md',
  'readable-verilog-generator/SKILL.md',
  'readable-verilog-generator/LICENSE.Apache-2.0',
  'readable-verilog-generator/references/interface-standard.md',
  'xilinx-suite/SKILL.md',
]

/**
 * Checks that the staged runtime contains the FPGA workflows and their resources.
 * @param {string} runtime Runtime directory containing the installed feature bundle.
 */
export function validateBundledSkills(runtime) {
  const root = join(runtime, 'node_modules', '@local', 'embodied-waveform', 'skills')
  for (const file of requiredSkillFiles) {
    if (!existsSync(join(root, file))) {
      throw new Error('Missing bundled Skill file ' + file + '. Rebuild the public runtime from the current source.')
    }
  }
}
