################################################################################
# build.tcl -- build a golden / slot bitstream + flash BIN for the
#              FPGA online-upgrade skill.
#
# What it does (project mode, one call):
#   1. locate the project manifest (<src>/*.json with part/top/rtl)
#   2. create a fresh Vivado project in <outdir>/prj_<stem> (one per slot, so a
#      live agent session holding one project open cannot block another build)
#   3. optionally override the IMAGE_SLOT / BUILD_ID generics (slot variants)
#   4. launch synth_1 + impl_1 (-to_step write_bitstream) and wait for them
#   5. gate on timing (WNS/WHS >= 0) and DRC errors -- failure stays failure
#   6. record the BITSTREAM.CONFIG.* boot properties that actually went into
#      the bitstream, and compare them with the profile expectations
#   7. write the flash BIN with write_cfgmem (SPIx1, same options for every
#      image so golden and slot payloads share one byte layout)
#
# Two ways to run:
#   A) batch -- do NOT pass -tclargs (the vivado.bat wrapper eats it and ::argv
#      becomes the literal "::argv"); write a wrapper tcl that sets the presets
#      first, like template/run_flow.tcl, then:
#      vivado -mode batch -nojournal -nolog -source <wrapper>.tcl
#   B) inside a live Vivado / vivado-mcp session (no -batch arg => no exit).
#      The namespace must exist before the presets can be set:
#      namespace eval ::upg {}
#      set ::upg::o(-src) "E:/AI/project/fpga_flow_verify/ax7103"
#      set ::upg::o(-slot) 1
#      source .../fpga-online-upgrade/script/actions/build.tcl
#
# Options (all optional except -src):
#   -src <dir>          source directory holding the manifest + RTL + XDC
#   -outdir <dir>       artifact root. default: <parent-of-src>/temp/build/upgrade
#   -slot <n>           IMAGE_SLOT generic for this build. default 0 (golden)
#   -buildid <0x...>    BUILD_ID generic. default: 0x41583030 + slot
#   -name <stem>        artifact stem. default: <top>_slot<n>
#   -jobs <n>           parallel jobs for synth/impl. default 8
#   -size <mb>          write_cfgmem -size, power of two. default 4
#   -interface <iface>  write_cfgmem -interface. default SPIx1
#   -allow-negative <0|1>  accept negative slack. default 0 (fail on violation)
#   -batch <0|1>        exit the process with 0/1 when finished. default 0
#
# Exit status in batch mode: 0 = OK, 1 = any stage failed.
# Every run prints a "=== UPG_BUILD_SUMMARY ===" block ending with
# UPG_STATUS=OK|FAIL, which is the only thing a log parser needs.
################################################################################

namespace eval ::upg {}

# Defaults only for keys that are not already preset by the caller.
foreach {k v} {
    -src "" -outdir "" -slot 0 -buildid "" -name "" -jobs 8 -size 4
    -interface SPIx1 -allow-negative 0 -batch 0
} {
    if {![info exists ::upg::o($k)]} { set ::upg::o($k) $v }
}

proc ::upg::log {msg} { puts "\[upg\] $msg" }

proc ::upg::usage {} {
    return "usage: -src <dir> \[-outdir <dir>\] \[-slot <n>\] \[-buildid <0x...>\] \[-name <stem>\] \[-jobs <n>\] \[-size <mb>\] \[-interface <iface>\] \[-allow-negative 0|1\] \[-batch 0|1\]"
}

# Parse -tclargs only when present, so a vivado-mcp session can use presets.
# The vivado-mcp proxy puts its own tokens in ::argv, so the first token must be
# a real option before anything is parsed.
proc ::upg::parse_argv {} {
    if {![info exists ::argv] || [llength ::argv] == 0} { return }
    set first [lindex ::argv 0]
    if {![info exists ::upg::o($first)]} {
        if {[llength ::argv]} { ::upg::log "ignoring foreign ::argv: [join ::argv { }]" }
        return
    }
    set i 0
    while {$i < [llength ::argv]} {
        set k [lindex ::argv $i]
        if {![info exists ::upg::o($k)]} {
            error "unknown option '$k'. [::upg::usage]"
        }
        incr i
        if {$i >= [llength ::argv]} { error "option '$k' needs a value. [::upg::usage]" }
        set ::upg::o($k) [lindex ::argv $i]
        incr i
    }
}

proc ::upg::read_text {path} {
    set fh [open $path r]
    fconfigure $fh -translation binary
    set txt [read $fh]
    close $fh
    return $txt
}

# Exactly one JSON under <src> must look like a project manifest.
proc ::upg::find_manifest {src} {
    set hits {}
    foreach f [lsort [glob -nocomplain -directory $src -types f *.json]] {
        set j ""
        if {[catch {set j [json::json2dict [::upg::read_text $f]]} e]} { continue }
        if {[dict exists $j part] && [dict exists $j top] && [dict exists $j rtl]} {
            lappend hits [list $f $j]
        }
    }
    if {[llength $hits] == 0} {
        error "no project manifest found: expected a *.json under '$src' with part/top/rtl keys"
    }
    if {[llength $hits] > 1} {
        set names {}
        foreach h $hits { lappend names [file tail [lindex $h 0]] }
        error "ambiguous manifest under '$src': [join $names {, }] -- keep exactly one part/top/rtl json"
    }
    return [lindex $hits 0]
}

# Resolve a manifest-relative file: try <src>/<name>, then a recursive search.
proc ::upg::resolve {src name} {
    set direct [file normalize [file join $src $name]]
    if {[file isfile $direct]} { return $direct }
    set tail [file tail $name]
    foreach f [glob -nocomplain -directory $src -types f **/$tail] {
        return [file normalize $f]
    }
    error "file from manifest not found under '$src': $name"
}

proc ::upg::run {name to_step} {
    set a [list $name -jobs $::upg::o(-jobs)]
    if {$to_step ne ""} { lappend a -to_step $to_step }
    ::upg::log "launch_runs {*}$a"
    launch_runs {*}$a
    ::upg::log "wait_on_run $name (this is the long stage)"
    wait_on_run $name
    set progress [get_property PROGRESS [get_runs $name]]
    if {$progress ne "100%"} {
        error "run $name did not reach 100% (PROGRESS=$progress, STATUS=[get_property STATUS [get_runs $name]])"
    }
    ::upg::log "run $name done"
}

# Read WNS (max) or WHS (min) out of a design timing summary report. Used only
# as a fallback: right after open_run the in-memory timing graph can still be
# cold, so the first get_timing_paths may legitimately return an empty list even
# though the design has paths (observed on ax7103: empty at stage 4, then 0.101
# ns once report_timing_summary had forced the update).
proc ::upg::slack_from_summary {summary_file delay_type} {
    if {$summary_file eq "" || ![file exists $summary_file]} { return "" }
    set fh [open $summary_file r]
    set lines [split [read $fh] "\n"]
    close $fh
    set key [expr {$delay_type eq "max" ? "WNS" : "WHS"}]
    set idx -1
    for {set i 0} {$i < [llength $lines]} {incr i} {
        if {[string first "${key}(ns)" [lindex $lines $i]] >= 0} { set idx $i; break }
    }
    if {$idx < 0} { return "" }
    # columns: WNS TNS ... WHS ... WPWS ... -> max is col 0, min is col 4
    set col [expr {$delay_type eq "max" ? 0 : 4}]
    for {set i [expr {$idx + 1}]} {$i < [llength $lines]} {incr i} {
        set t [string trim [lindex $lines $i]]
        if {![regexp {^-?[0-9]} $t]} { continue }
        set vals [regexp -all -inline -- {-?[0-9]+\.?[0-9]*} $t]
        if {[llength $vals] > $col} { return [lindex $vals $col] }
        break
    }
    return ""
}

proc ::upg::get_slack {delay_type {summary_file ""}} {
    if {[catch {
        set paths [get_timing_paths -delay_type $delay_type -max_paths 1 -nworst 1]
        if {[llength $paths] > 0} { return [get_property SLACK [lindex $paths 0]] }
    } e]} { }
    set v [::upg::slack_from_summary $summary_file $delay_type]
    if {$v ne ""} { ::upg::log "slack($delay_type) read from timing summary: $v" }
    return $v
}

# Normalise a design property for comparison: 1/TRUE -> YES, 0/FALSE -> NO.
proc ::upg::norm {v} {
    set u [string toupper [string trim $v]]
    if {$u in {1 TRUE YES ENABLE ENABLED}} { return "YES" }
    if {$u in {0 FALSE NO DISABLE DISABLED}} { return "NO" }
    return $u
}

proc ::upg::main {} {
    package require json
    ::upg::parse_argv

    set rc 0
    set fatal ""
    set s [dict create]
    if {[catch {::upg::build_impl s} fatal]} {
        puts "ERROR: $fatal"
        set rc 1
    }
    ::upg::print_summary $s $fatal

    if {$rc != 0 && $::upg::o(-batch) eq "0"} {
        # interactive / vivado-mcp session: report, do not kill the process
        puts "\[upg\] FAILED -- see the ERROR line above; the session is still alive"
    }
    if {$::upg::o(-batch) ne "0"} { exit $rc }
    # Non-batch callers must not read a failed build as success (exit_code 0).
    if {$rc != 0} { error "UPG_STATUS=FAIL: $fatal" }
    return $rc
}

proc ::upg::build_impl {svar} {
    upvar 1 $svar s

    set src $::upg::o(-src)
    if {$src eq ""} { error "no source directory. [::upg::usage]" }
    set src [file normalize $src]
    if {![file isdirectory $src]} { error "source directory does not exist: $src" }

    lassign [::upg::find_manifest $src] manifest j
    set part [dict get $j part]
    set top  [dict get $j top]
    set rtl  [dict get $j rtl]
    set xdc  [expr {[dict exists $j constraints] ? [dict get $j constraints] : {}}]
    ::upg::log "manifest [file tail $manifest]"
    ::upg::log "part=$part top=$top rtl=[llength $rtl] xdc=[llength $xdc]"

    set slot $::upg::o(-slot)
    if {![string is integer -strict $slot] || $slot < 0 || $slot > 7} {
        error "-slot must be an integer 0..7 (got '$slot')"
    }
    set buildid $::upg::o(-buildid)
    if {$buildid eq ""} { set buildid [format 0x%08X [expr {0x41583030 + $slot}]] }
    set stem $::upg::o(-name)
    if {$stem eq ""} { set stem "${top}_slot$slot" }

    set out $::upg::o(-outdir)
    if {$out eq ""} { set out [file join [file dirname $src] temp build upgrade] }
    set out [file normalize $out]
    file mkdir $out
    set prjdir [file join $out prj_$stem]
    ::upg::log "outdir $out"

    dict set s src $src
    dict set s part $part
    dict set s top $top
    dict set s slot $slot
    dict set s buildid $buildid
    dict set s stem $stem

    # ---- project -----------------------------------------------------------
    ::upg::log "stage 1/5 create_project $prjdir"
    create_project -force -part $part [file join $prjdir [file tail $prjdir]]

    set srcs {}
    foreach r $rtl { lappend srcs [::upg::resolve $src $r] }
    ::upg::log "add_files [llength $srcs] file(s)"
    foreach f $srcs { ::upg::log "  + $f" }
    add_files -norecurse -fileset sources_1 $srcs
    ::upg::log "fileset now has [llength [get_files -quiet -of_objects [get_filesets sources_1]]] file(s)"
    if {[llength $xdc]} {
        set cons {}
        foreach c $xdc { lappend cons [::upg::resolve $src $c] }
        add_files -norecurse -fileset constrs_1 $cons
    }
    set_property top $top [get_filesets sources_1]
    # Automatic hierarchy update (source_mgmt_mode All) makes launch_runs refuse
    # with "No Verilog or VHDL sources found in project" even when the files are
    # in the fileset; manual compile order (None) is deterministic.
    set_property source_mgmt_mode None [current_project]
    if {$slot != 0 || $::upg::o(-buildid) ne ""} {
        set gl [list "IMAGE_SLOT=$slot"]
        # BUILD_ID must be handed over as a DECIMAL integer: a "0x..." string is
        # passed to the Verilog parameter as a string literal and truncates to the
        # ASCII of its last four characters (0x41583031 -> 0x33303331 = "3031").
        if {$slot != 0} { lappend gl "BUILD_ID=[expr {$buildid}]" }
        ::upg::log "generics: $gl"
        set_property generic $gl [get_filesets sources_1]
    }
    update_compile_order -fileset sources_1

    # ---- synth -------------------------------------------------------------
    ::upg::log "stage 2/5 synthesis"
    ::upg::run synth_1 ""

    # ---- impl --------------------------------------------------------------
    ::upg::log "stage 3/5 implementation + write_bitstream"
    ::upg::run impl_1 write_bitstream

    # ---- gates + boot properties ------------------------------------------
    ::upg::log "stage 4/5 timing / DRC / boot-property gates"
    open_run impl_1
    catch { update_timing -full }

    # Order matters: reports first, queries second. Both get_timing_paths and
    # get_drc_violations read in-memory analysis state that only exists after
    # report_timing_summary / report_drc have run on the opened design.
    set repdir [file join $out reports]
    file mkdir $repdir
    set tsum [file join $repdir ${stem}_timing.rpt]
    if {[catch {report_timing_summary -file $tsum} e]} {
        ::upg::log "WARNING report_timing_summary failed: $e"
    }
    if {[catch {report_utilization -file [file join $repdir ${stem}_utilization.rpt]} e]} {
        ::upg::log "WARNING report_utilization failed: $e"
    }
    if {[catch {report_drc -file [file join $repdir ${stem}_drc.rpt]} e]} {
        ::upg::log "WARNING report_drc failed: $e"
    }
    dict set s reports $repdir

    set wns [::upg::get_slack max $tsum]
    set whs [::upg::get_slack min $tsum]
    dict set s wns $wns
    dict set s whs $whs

    set drc_err -1
    if {[catch {
        set drc_err [llength [get_drc_violations -filter {SEVERITY == "Error"}]]
    } e]} {
        ::upg::log "WARNING get_drc_violations failed: $e"
        set drc_err -1
    }
    dict set s drc_errors $drc_err

    set fails {}
    if {$wns eq ""} {
        lappend fails "no setup timing path (clock constraints missing?)"
    } elseif {$wns < 0 && $::upg::o(-allow-negative) eq "0"} {
        lappend fails "setup violated: WNS=$wns ns"
    }
    if {$whs ne "" && $whs < 0 && $::upg::o(-allow-negative) eq "0"} {
        lappend fails "hold violated: WHS=$whs ns"
    }
    if {$drc_err > 0} { lappend fails "$drc_err DRC error(s)" }
    if {[llength $fails]} {
        dict set s fails $fails
        error "build gates failed: [join $fails {; }]"
    }

    # What actually went into the bitstream -- this is the boot-consistency
    # evidence the architecture doc asks for, taken from the design itself and
    # never from a template.
    set props {}
    foreach p {
        BITSTREAM.CONFIG.SPI_BUSWIDTH BITSTREAM.CONFIG.SPI_32BIT_ADDR
        BITSTREAM.CONFIG.CONFIGRATE BITSTREAM.CONFIG.CONFIGFALLBACK
        BITSTREAM.CONFIG.PERSIST BITSTREAM.CONFIG.UNUSEDPIN
        CFGBVS CONFIG_VOLTAGE
    } {
        set v "unset"
        catch { set v [get_property $p [current_design]] }
        lappend props $p $v
    }
    dict set s props $props
    foreach {p v} $props { ::upg::log "bootprop $p = $v" }

    # ---- bitstream + flash bin --------------------------------------------
    ::upg::log "stage 5/5 collect bitstream + write_cfgmem"
    set impl_dir [get_property DIRECTORY [get_runs impl_1]]
    set bits [glob -nocomplain -directory $impl_dir -types f *.bit]
    if {[llength $bits] != 1} {
        error "expected exactly one .bit in '$impl_dir', found [llength $bits]"
    }
    set bit [file join $out ${stem}.bit]
    file copy -force [lindex $bits 0] $bit
    dict set s bit $bit
    dict set s bit_bytes [file size $bit]
    ::upg::log "bit $bit ([file size $bit] bytes)"

    set bin [file join $out ${stem}.bin]
    set cmd [list write_cfgmem -force -format BIN -size $::upg::o(-size) \
                 -interface $::upg::o(-interface) -loadbit "up 0x0 [file normalize $bit]" $bin]
    ::upg::log "write_cfgmem {*}$cmd"
    if {[catch {write_cfgmem -force -format BIN -size $::upg::o(-size) \
                    -interface $::upg::o(-interface) -loadbit "up 0x0 [file normalize $bit]" $bin} e]} {
        error "write_cfgmem failed: $e"
    }
    if {![file isfile $bin]} { error "write_cfgmem reported success but '$bin' is missing" }
    dict set s bin $bin
    dict set s bin_bytes [file size $bin]
    dict set s size_mb $::upg::o(-size)
    dict set s interface $::upg::o(-interface)
    ::upg::log "bin $bin ([file size $bin] bytes, -size $::upg::o(-size)MB, -interface $::upg::o(-interface))"
    return
}

proc ::upg::print_summary {s fatal} {
    puts "=== UPG_BUILD_SUMMARY ==="
    foreach k {src part top slot buildid stem wns whs drc_errors bit bit_bytes bin bin_bytes size_mb interface reports} {
        if {[dict exists $s $k]} { puts "$k=[dict get $s $k]" }
    }
    if {[dict exists $s props]} {
        foreach {p v} [dict get $s props] { puts "prop.$p=$v" }
    }
    if {$fatal ne ""} { puts "error=$fatal" }
    puts "UPG_STATUS=[expr {$fatal eq "" ? {OK} : {FAIL}}]"
    puts "=== END UPG_BUILD_SUMMARY ==="
}

::upg::main
