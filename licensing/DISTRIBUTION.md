# Distributing Grid Zero and software built with it

Use these examples alongside the [license](TERMS.md), [runtime permissions](PERMISSIONS.md)
and [file map](map.json). Start with what you deliver, the source of each
component and the permissions its authors grant. A marketplace listing,
price or file extension alone does not decide which terms apply.

## Distribution examples

| Distribution case | Expected application |
| --- | --- |
| Reuse of Hello Grid or either AI Dev starter | Preserve the MIT notice when copying the example or substantial portions. Check any Grid implementation included with it separately. |
| Reuse of Player Stats, its example, tests, configuration or docs | Include the [MIT notice](texts/MIT.txt) with copies or substantial portions. Check any separately sourced Grid code under its own terms. |
| Distribution including AI Dev and Player Stats | Apply MIT to the Player Stats folder. Check the availability of the runtime permissions for AI Dev, including when both modules ship together. |
| Free or paid drawing tool distributed separately that runs only in Grid | The distributor relying on 1 must include the module credit. Independent code can stay proprietary. |
| Multi-host editor with optional Grid support | Optional compatibility alone triggers no credit. Assess a separately distributed Grid-only adapter on its own. |
| Independent client speaking a compatible protocol with no Grid code | No permission triggered by compatibility alone. Check any protocol and dependency rights separately. |
| Offline drawing app with a fixed engine and proprietary tools, sold directly | 1 for independent software and 2 for the combined app. Credit, notices, covered source and applicable installation materials. No extra build kit for the proprietary tools. |
| Seller coordinates a free launcher and a required paid game download | Assess the integrated product, including who supplies both parts. Separate steps alone do not avoid the credit when relying on 1 and 2. |
| User chooses an independently sold plugin for an existing runtime | Check the seller's module credit under 1. The user's private installation creates no credit duty and does not turn the plugin into a standalone app. |
| GPL-compliant standalone app, or a genuine aggregate with separate art | No special credit if distribution is already authorized without 1 or 2. Keep ordinary notices and check the artwork rights. |
| Paid game with runtime patches, content checks and protected matchmaking | Same duties as the offline app if relying on the combination grant. Supply covered changes when required. No extra modding or admission requirement. Check section 6 before relying on an access restriction. |
| Same game sold under conflicting mandatory store rules | Add 3 for those conflicts only. Review the exact terms and signing route. Verify matching source delivery under the applicable GPL section 6 method. |
| Store distribution of the Covered Runtime alone | 3 where needed and available. No standalone condition solely from the store channel. |
| Distributor removes 1 or 2 | The remaining permissions cannot supply the missing combination right. Obtain the missing rights or use a distribution already authorized without them. |

### Mixed builds

A developer replaces a core service with independent software. A changed
import in the Grid loader remains covered. The developer can keep the independent code proprietary. Trace any shared generator, schema, script or header
to identify what is required to modify and build the covered portion itself.
Deleting the private implementation and leaving an unresolved import can
make the remaining source unusable. Providing a no-op stand-in can help
test a build but cannot replace omitted covered changes. No particular
harness, app rebuild kit or runtime selection mechanism is prescribed.
If you cannot separate a required build input, resolve its license before distributing the build.

## Check a build before distribution

1. Identify the exact runtime version, covered changes and required build inputs.
   Preserve applicable license, copyright and change notices. Supply matching
   source and any required installation information.
2. Test the [source delivery method](README.md#source-delivery-through-stores)
   from a recipient’s perspective. Include updates, earlier builds and shared
   purchases where available.
3. Check the [module and application credits](README.md#when-to-credit-grid-zero)
   and [branding](BRANDING.md). A badge is optional. A text credit alone
   does not authorize presenting a fork as an official release.
4. Check each dependency separately. Follow the [artifact checks](../THIRD-PARTY-NOTICES.md)
   for the files you ship, including decoders, icon notices and
   [PDF fonts](../docs/PDF_FONTS.md).
5. For each store, distinguish requirements you cannot decline from settings
   you control. Test direct downloads separately. Preserve rights in the source
   and in copies made from it. If a store condition prevents compliance and
   no applicable permission covers it, choose another distribution method.
