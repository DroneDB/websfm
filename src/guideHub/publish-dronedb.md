---
id: publish-dronedb
title: Publish to DroneDB
summary: Upload the results of a project to the DroneDB dataset its photos came from.
category: Products and export
order: 130
---
**Export ▸ Publish to DroneDB** uploads results to the dataset the project came from, where
DroneDB shows them like any other upload. It needs a project started from the Hub.

## What is offered
The main product of each kind: orthophoto (GeoTIFF), DSM and DTM (GeoTIFF), point cloud
(LAZ) and mesh (OBJ with its texture and a georeference file). To publish another variant,
make it the main one first. An orthophoto, DSM or DTM needs a coordinate system, so
georeference the model before you build them. An outdated product is marked and starts
unticked. When the project has GCP marks, they can go along as `gcp_list.txt`.

## Where it goes
The folder is `local_processing/` and the project's name unless you type another one. A
file that is there already is only replaced when you choose **Replace**; with **New name**
it is kept. A mesh under a new name goes into a new folder, because its own folder,
`websfm_model`, keeps its name.

## While it uploads
The products are made and sent one at a time. One that fails does not stop the others, and
**Retry failed** sends only what is missing. When your session ends the upload waits: sign
in in another tab and press **Continue**.

## Size limits
The files are made in this browser, so a product has to fit its memory, and a cloud that
is only streamed from disk is not offered. The files count toward the storage of the owner of the organization.
