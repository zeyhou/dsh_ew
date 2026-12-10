################################################################################
# upgrade.tcl -- drive upgrade-cli.exe over Ethernet from Tcl.
#
# The golden image speaks a small UDP protocol; upgrade-cli.exe is its host side.
# This wrapper adds what the CLI does not do on its own:
#   * resolve the CLI from the workspace (no PATH guessing)
#   * preflight: is the host really on the board's /24? (ipconfig, no WMI)
#   * always write a timestamped log with --log
#   * one machine-readable summary line, UPG_CLI_STATUS=OK|FAIL
#
# Options:
#   -action <info|versions|upgrade|iprog>   default info
#   -file <bin>        payload for upgrade / verify
#   -slot <1-7>        target slot for upgrade (default 1; slot 0 is golden)
#   -version <a.b.c.d> slot version submitted with END (optional)
#   -ip <addr>         default 192.168.0.100
#   -port <n>          default 54321
#   -cli <path>        override the CLI path
#   -root <dir>        workspace root for CLI resolution and default log dir
#   -log-dir <dir>     default <root>/temp/log
#   -no-verify / -no-iprog / -yes   pass-through switches
#   -batch <0|1>       exit the process 0/1 (default 0: keep a live session alive)
#
# Exit status in batch mode: 0 = OK, 1 = CLI said no, 2 = usage/preflight.
#
# Usage inside a live session:
#   namespace eval ::upg {}
#   set ::upg::c(-action) info
#   set ::upg::c(-root) "E:/AI/project/fpga_flow_verify"
#   source .../fpga-online-upgrade/script/actions/upgrade.tcl
################################################################################

namespace eval ::upg {}

foreach {k v} {
    -action "info" -file "" -slot 1 -version "" -ip "192.168.0.100" -port 54321 \
    -cli "" -root "" -log-dir "" -no-verify 0 -no-iprog 0 -yes 0 -batch 0
} {
    if {![info exists ::upg::c($k)]} { set ::upg::c($k) $v }
}

# ---- argument parsing ------------------------------------------------------
set ::upg::known {-action -file -slot -version -ip -port -cli -root -log-dir
                  -no-verify -no-iprog -yes -batch}

proc ::upg::usage {} {
    puts "usage: -action info|versions|upgrade|iprog \[-file <bin>\] \[-slot <1-7>\]"
    puts "       \[-version a.b.c.d\] \[-ip <addr>\] \[-port <n>\] \[-root <dir>\]"
    puts "       \[-no-verify\] \[-no-iprog\] \[-yes\] \[-batch 0|1\]"
}

proc ::upg::parse_argv {} {
    if {[llength $::argv] == 0} { return 1 }
    if {[lsearch -exact $::upg::known [lindex $::argv 0]] < 0} {
        puts "\[upg\] ignoring foreign ::argv: $::argv"
        return 1
    }
    set i 0
    while {$i < [llength $::argv]} {
        set k [lindex $::argv $i]
        if {[lsearch -exact $::upg::known $k] < 0} { error "unknown option '$k'" }
        if {$k in {-no-verify -no-iprog -yes}} {
            set ::upg::c($k) 1
            incr i
            continue
        }
        if {[incr i] >= [llength $::argv]} { error "option $k wants a value" }
        set ::upg::c($k) [lindex $::argv $i]
        incr i
    }
    return 1
}

proc ::upg::finish {msg ok} {
    puts "=== UPG_CLI_SUMMARY ==="
    puts "action=$::upg::c(-action) target=$::upg::c(-ip):$::upg::c(-port) file=$::upg::c(-file) slot=$::upg::c(-slot)"
    if {$msg ne ""} { puts "detail=$msg" }
    puts "UPG_CLI_STATUS=[expr {$ok ? {OK} : {FAIL}}]"
    if {$::upg::c(-batch)} { exit [expr {$ok ? 0 : 1}] }
    return $ok
}

# ---- helpers ---------------------------------------------------------------
proc ::upg::find_cli {} {
    if {$::upg::c(-cli) ne ""} {
        if {![file exists $::upg::c(-cli)]} { error "\[cli\] not found: $::upg::c(-cli)" }
        return [file normalize $::upg::c(-cli)]
    }
    foreach cand [list \
            [file join $::upg::c(-root) ax7103 upgrade-cli.exe] \
            [file join $::upg::c(-root) upgrade-cli.exe] \
            [file join $::upg::c(-root) tools upgrade-cli.exe]] {
        if {[file exists $cand]} { return [file normalize $cand] }
    }
    error "\[cli\] upgrade-cli.exe not found under $::upg::c(-root)"
}

# Host must share the board's /24. WMI is unavailable under the agent sandbox,
# so parse ipconfig. Returns {ok mask_addrs}. Never fatal: a wrong subnet is
# worth a warning, and the CLI attempt is the real test.
proc ::upg::net_preflight {} {
    set ips {}
    if {[catch {exec ipconfig 2>@1} txt]} {
        puts "\[nic\] ipconfig failed: $txt"
        return {unknown {}}
    }
    foreach line [split $txt \n] {
        if {[regexp {IPv4[^:]*:\s*([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)} $line -> ip] ||
            [regexp {IP Address[^:]*:\s*([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)} $line -> ip]} {
            lappend ips $ip
        }
    }
    if {[llength $ips] == 0} {
        puts "\[nic\] no IPv4 address found in ipconfig output"
        return {unknown {}}
    }
    puts "\[nic\] host IPv4: [join $ips { }]"
    set want [join [lrange [split $::upg::c(-ip) .] 0 2] .].0/24
    foreach ip $ips {
        set ip24 "[join [lrange [split $ip .] 0 2] .].0/24"
        if {$ip24 eq $want} {
            puts "\[nic\] host is on $want"
            return {ok $ips}
        }
    }
    puts "\[nic\] WARNING: no host address on $want -- check the cable/adapter"
    return {warn $ips}
}

# exec and return {exit_code output}
proc ::upg::run_cli {cli args} {
    set cmd [list $cli {*}$args]
    puts "\[cli\] $cmd"
    set rc [catch {exec {*}$cmd 2>@1} out opts]
    if {$rc == 0} {
        foreach line [split $out \n] { if {$line ne ""} { puts "  $line" } }
        return [list 0 $out]
    }
    set code 1
    if {[dict exists $opts -errorcode]} {
        set ec [dict get $opts -errorcode]
        if {[lindex $ec 0] eq "CHILDSTATUS"} { set code [lindex $ec end] }
    }
    foreach line [split $out \n] { if {$line ne ""} { puts "  $line" } }
    if {$out eq ""} { puts "  $opts" }
    return [list $code $out]
}

# ---- main ------------------------------------------------------------------
::upg::parse_argv
if {$::upg::c(-root) eq ""} {
    set ::upg::c(-root) [file normalize [file join [file dirname [info script]] .. .. .. ..]]
}
if {$::upg::c(-log-dir) eq ""} { set ::upg::c(-log-dir) [file join $::upg::c(-root) temp log] }
file mkdir $::upg::c(-log-dir)
set stamp [clock format [clock seconds] -format "%Y%m%d_%H%M%S"]
set logf  [file join $::upg::c(-log-dir) "upg_cli_$::upg::c(-action)_$stamp.log"]

if {[catch {
    set cli [::upg::find_cli]
    puts "\[cli\] using $cli"
    lassign [::upg::net_preflight] nic ips

    set args [list --ip $::upg::c(-ip) --port $::upg::c(-port) --log $logf]
    switch -- $::upg::c(-action) {
        info     { lappend args --info }
        versions { lappend args --versions }
        iprog {
            if {$::upg::c(-slot) < 1 || $::upg::c(-slot) > 7} { error "\[arg\] iprog slot must be 1..7" }
            lappend args --iprog $::upg::c(-slot) --yes
        }
        upgrade {
            set f $::upg::c(-file)
            if {$f eq ""} { error "\[arg\] -action upgrade needs -file" }
            if {![file exists $f]} { error "\[arg\] no such file: $f" }
            set sz [file size $f]
            if {$sz == 0} { error "\[arg\] empty file: $f" }
            if {$sz > 0x800000} { error "\[arg\] $sz bytes > slot size 8388608" }
            if {$::upg::c(-slot) < 1 || $::upg::c(-slot) > 7} { error "\[arg\] slot must be 1..7" }
            set sha [string trim [lindex [split [exec certutil -hashfile $f SHA256] \n] 1]]
            puts "\[file\] $f  $sz bytes  sha256=$sha"
            lappend args --file $f --slot $::upg::c(-slot) --yes
            if {$::upg::c(-version) ne ""} { lappend args --ver $::upg::c(-version) }
            if {$::upg::c(-no-verify)} { lappend args --no-verify }
            if {$::upg::c(-no-iprog)}   { lappend args --no-iprog }
        }
        default { error "\[arg\] unknown -action '$::upg::c(-action)'" }
    }

    lassign [::upg::run_cli $cli {*}$args] rc out
    set detail "cli exit=$rc log=$logf"
    if {$rc == 0} { ::upg::finish $detail 1 } else { ::upg::finish $detail 0 }
} err]} {
    puts "\[upg\] ERROR: $err"
    ::upg::finish $err 0
}
