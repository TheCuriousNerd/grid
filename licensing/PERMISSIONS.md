# Grid Zero runtime additional permissions

> These terms apply only to distributions that adopt them in a root `LICENSE.md`.
> Reproducing this text alone grants no rights.

Additional permissions under [GPLv3 §7](texts/GPL-3.0-only.txt).

## Scope and definitions

Each copyright holder who expressly applies this notice to material grants
every recipient the following additional permissions under section 7 of the
GNU General Public License version 3 (GPL), to the extent of that holder's
authority over that material. Terms defined in the GPL retain their meanings.

“Covered Runtime” means the GPL-covered Grid Zero runtime implementation
and covered modifications of it, whether or not any additional permission
applies. Each permission applies only to material for which the relevant
rights holders have granted it and for which it remains available. To rely
on a permission for a combination, you must have sufficient rights for
every part whose terms would otherwise prevent that combination or its
distribution. No permission changes the license of other material.

For these permissions the Covered Runtime includes the original implementation
of the optional AI Dev add-on identified in the runtime group of the
[file map](map.json). Including AI Dev is optional. This designation
does not extend these permissions to MIT templates, tests, documentation,
external tools, third-party material or a user's independent work.

“Independent Module” means a separately identifiable software implementation
authored independently of the Covered Runtime implementation. It may depend
entirely on the Covered Runtime. Independence does not require technical
separability, a separate file or the ability to run on its own. Except for
the interface material allowed by permission 1, any incorporation or
adaptation of covered implementation code requires separate authorization
on terms you satisfy. Permission to combine the parts cannot itself supply
that authorization. Any incorporated material remains subject to its own terms.

“Standalone Application” means an integrated product for which the distributor
supplies both the Covered Runtime and independent application functionality
to deliver the product's own application experience. Coordinated installation
steps, including a required download supplied as part of that product, may
form one offering. A general-purpose runtime distribution or fork, an
Independent Module supplied alone, or a user's selection of separately
obtained modules does not by itself meet this definition. Product names,
packaging and the presence or absence of a module loader do not decide it.

## 1. Independent modules and replacements

You may develop, execute, modify, load, link, combine and reproduce Independent
Modules with the Covered Runtime. You may extend, intercept, override or
replace any or all runtime functionality, including core modules, individually
or together. No project approval, marketplace listing, royalty, compatibility
certification or particular interface is required.

This permission applies regardless of the integration technique, including
documented or undocumented interfaces, direct calls, inheritance, shared data
structures, hooks, runtime overrides, static or dynamic linking and bundling.
Using the same identifiers, behaviour or process, requiring a modified
Covered Runtime or distributing the parts together does not by itself defeat
independence. No interface list or documentation update is required for new interactions.

### Conveying the combination

Subject to the standalone limitation below, you may convey an Independent
Module alone or convey the resulting combination with the Covered Runtime,
including in one executable. You may license the Independent Module separately
on terms of your choice, commercially and without disclosing its source.
For this purpose, GPL section 5(c), including as applied by section 6, does
not require you to license that module under the GPL solely because of the
combination.

**Standalone limitation.** Permission 1 alone does not authorize conveying
the combination as a Standalone Application. To rely on these combination
rights for that conveyance, both permissions 1 and 2 must be available and
you must meet their conditions, including the text credit in permission 2.
Removing permission 2 does not enlarge permission 1. This limitation does
not apply to acts permitted without these combination rights. Distributing
an Independent Module on its own does not trigger permission 2. The module
credit below applies independently of permission 2.

### Credit for separately distributed modules

If you rely on any part of permission 1 to convey an Independent Module
separately and that module depends entirely on the Covered Runtime, you
must include a readable text credit identifying the Grid Zero runtime.
This applies whether the module is free or paid and even if the recipient
already has the runtime or obtains it elsewhere.

Assess the module as supplied. It depends entirely on the Covered Runtime
if it cannot perform its intended function without that runtime or a
modified version of it. Merely offering optional Grid compatibility is
insufficient. Assess a separately supplied adapter on its own.

Place the credit in Credits, About, Legal Notices or an equivalent location
readily accessible to recipients. For a module without a user interface,
include it in a README or legal notices delivered with the module. For
example, “This module requires the Grid Zero runtime.” Equivalent wording
and translations are welcome. Identify a modified runtime's origin
accurately. No logo or startup screen is required. A badge or store
listing alone does not satisfy this condition.

This credit is a condition of relying on permission 1 for that conveyance.
It imposes no duty for private use or for conveyance already authorized
without permission 1. It supplements applicable notices and does not
require disclosure of the independent module's source.

### Covered source

For a permitted combination, the Corresponding Source required for the
Covered Runtime excludes the independent implementation and materials used
solely to build the independent parts, even for a required module or a
module linked into a single binary. This exclusion does not excuse
withholding the preferred form of covered implementation code or covered
modifications, associated interface definitions, or the source and scripts
required to generate, install, run and modify the covered portion itself.

If a file or build script serves both parts, provide the covered material
in its preferred form for modification and the inputs required for the
covered work. The GPL continues to apply to covered patches to the loader
or a built-in service. Moving, wrapping, translating, generating or renaming
covered implementation code does not exempt it. Preserve all other applicable
GPL conditions, including those in section 5(a), (b) and (d).

### Interface material

For interoperability, you may reproduce, adapt and convey on terms of your
choice the Covered Runtime interface material reasonably needed for that
purpose, including names, signatures, declarations, types, constants,
schemas and message layouts. This includes distributing that material in
a compatible client or development kit without the Covered Runtime and
allowing recipients to reuse it for interoperability.

This allowance excludes implementation bodies, algorithms expressed in
code and executable logic, even if embedded in declarations, schemas or
generated bindings. Using this allowance alone does not trigger permission 2.
Interoperability without using covered material requires no permission
under this notice. This permission grants no access to another person's
systems or data.

## 2. Standalone applications

You may use the Covered Runtime as a general-purpose application engine
and convey it with independently authored software, content and assets as a
Standalone Application under your own branding, commercially or free of
charge. No separate Grid installation, project account, marketplace,
royalty or connection to the Grid ecosystem is required.

To rely on this permission for separately licensed application software,
that software must qualify as an Independent Module and permission 1 must
apply, even if compiled into the executable without a module loader.
Permission 2 alone does not authorize that combination. You may license
the independent parts separately without extending the GPL to them solely
because of the combination. Direct distribution does not require permission 3.

### Credit

When conveying a Standalone Application in reliance on this permission,
include a readable text credit identifying the Grid Zero runtime in the
application’s Credits, About or Legal Notices section, or an equivalent
location readily accessible to recipients. If there is no user interface,
include the credit in the legal notices delivered with the application.
For example, “This application uses the Grid Zero runtime.” Equivalent
wording and translations are welcome. For a modified runtime, identify its
origin accurately, for example, “Includes a modified version of Grid Zero.”

The text credit is a condition of relying on permission 2. It does not
apply to a conveyance already authorized without permission 2, including
one fully permitted by the GPL alone. No startup screen, logo or promotional
placement is required. A visual badge alone does not replace the text credit.
The credit supplements applicable license, copyright, modification and
source notices.

### Runtime obligations and application design

Preserve recipients’ applicable GPL rights in the Covered Runtime. Supply
the applicable license and notices. For object code conveyances, provide
the complete matching Corresponding Source for the Covered Runtime under
GPL section 6, including covered modifications and the materials described
in permission 1. Supply any required Installation Information, subject only
to the limited relief in permission 3. Terms for independent parts must
respect these rights.

Beyond applicable license obligations, these permissions require no
proprietary application source, assets, object files, separate relinking
materials or replacement binaries for independent parts. They impose no
independent requirement to make the whole application rebuildable, to let
recipients swap the embedded runtime or to ensure a modified runtime works
with the application.

You may omit or disable features, use reasonable integrity checks, protect
proprietary content and meet platform requirements, subject to the applicable
GPL terms and these permissions. You need not offer modding, user-installable
modules, a module manager, a developer console, arbitrary code execution,
networking, federation, external connectivity, interoperability with Grid Zero,
a portable edition or a runtime replacement interface. The application itself
can remain offline when complying with source delivery obligations.

These permissions impose no duty to support modified installations or admit
modified clients to protected multiplayer services. Any independently applicable
GPL section 6 obligations, including limits concerning network access, remain
in force except as expressly provided below.

## 3. Distribution through application stores

A distributor or store operator may rely on permission 3 only for its own
acts in delivering a particular copy through a third-party application store.
It applies on the same terms to every distributor, including competing forks,
for original or modified builds and Standalone Applications.

### Mandatory conflicts only

Only to the extent necessary for that delivery, you may comply with mandatory
store or platform terms and technical controls governing account or device
eligibility, signing, installation, copying and redistribution of the
store-delivered copy, despite conflicting GPL sections 6, 10 and 12 as to
those specific limits and subject to the protections below.

A condition is mandatory only if it is imposed independently of the party
relying on this permission and that party cannot disable or decline it while
using that channel. A party cannot create a qualifying restriction for itself
through an affiliate or by acting in another role. Optional settings,
self-imposed agreements and chosen business models do not qualify.

This relief does not authorize broader sublicensing, unrelated exploitation
or restrictions on separately supplied source or copies made from that source.
It does not extend to distribution outside that channel. Nothing here waives
GPL section 2 or section 3. Permission 3 supplies neither permission 1 nor
permission 2 and does not waive either the module credit or the standalone
credit. Permission 3 may be used on its own when the combination rights in
permissions 1 and 2 are unnecessary.

### Installation Information

First determine whether GPL section 6 requires Installation Information
for the transaction. Where it does, permission 3 excuses only the provision
of private signing credentials or equivalent authorization that mandatory
store or platform rules prevent you from providing for that channel.
Provide all other required Installation Information. If you can meet the
installation requirement without disclosing those credentials, provide
that workable alternative. There is no general exception for
distributor-selected locks or denial of installation.

### Source delivery

For each build conveyed in reliance on permission 3, provide the complete
matching Corresponding Source for the Covered Runtime, including covered
modifications, in accordance with GPL section 6. Permission 3 does not relax
those source obligations or restrict recipients’ GPL rights to use, modify
and redistribute that source. Follow the applicable GPL delivery method,
including its requirements for who can obtain source, how, at what cost
and for how long.

We encourage public hosting of versioned source archives. Permission 3
imposes no additional public hosting requirement. Where the applicable
GPL method requires public access, that requirement still applies.

## Common limits

Identify the applicable permissions in the relevant source files or give
a notice there pointing to their text. If you remove a permission under
GPL section 7, do not represent it as available for the affected material.
Removal does not expand any remaining grant. A distributor who needs
a removed permission must obtain the necessary rights separately or
distribute on terms that do not require it.

These permissions grant no endorsement, trademark rights or rights to material
outside the grantors' authority. All other applicable GPL terms remain in force.
You may remove additional permissions as provided in GPL section 7. A recipient
may rely only on permissions actually applicable to the material being used.
The permissions do not by themselves cover additions by other authors or
independently licensed dependencies. Nothing here reduces rights otherwise
available under the GPL or applicable law, or requires reliance on an additional
permission for an act already allowed without it.
